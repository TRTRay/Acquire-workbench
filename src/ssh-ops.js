import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';

const agentFile = fileURLToPath(new URL('../agent/wimap_agent.py', import.meta.url));
const loggerFile = new URL('../agent/bin/log_to_file_sync', import.meta.url);
export const loggerSha256 = 'a4fe6d0b8b6da66d819a792863ff76ba1dff8e7f94971f10c0f9a5c2eea44c4c';

export function resolveCredentials(device, defaults = {}) {
  if (!isIPv4(device.ip)) throw new Error('Expected an IPv4 address');
  let username = device.username ?? defaults.username;
  if (username === undefined) {
    const octet = Number(device.ip.split('.').at(-1));
    const rule = device.username_rule ?? defaults.username_rule ?? 'wifi-last-octet-div10';
    if (rule !== 'wifi-last-octet-div10' || !octet || octet % 10) {
      throw new Error('Provide an explicit username for this IP or username rule');
    }
    username = 'wifi-' + octet / 10;
  }
  if (typeof username !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(username)) throw new Error('Invalid SSH username');
  const password = device.password ?? defaults.password ?? '123456';
  if (typeof password !== 'string' || !password.length || /[\0\r\n]/.test(password)) throw new Error('Invalid SSH password');
  return { username, password };
}

const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

export function resolveSettings(target, defaults) {
  const { username, password } = resolveCredentials(target, defaults);
  const merged = { ...defaults, ...target };
  const path = value => {
    const result = value.replaceAll('{username}', username);
    if (!result.startsWith('/') || result === '/' || posix.normalize(result) !== result || /[\0\r\n]/.test(result)) {
      throw new Error('Expected an absolute remote path');
    }
    return result;
  };
  const dir = path(merged.agent_remote_dir ?? '/home/{username}/wimap-agent');
  const bins = { ...defaults?.paths, ...target.paths };
  const port = merged.agent_port ?? 8765;
  const sshPort = merged.ssh_port ?? 22;
  for (const n of [port, sshPort]) {
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('Invalid port');
  }
  const captureDir = path(merged.capture_remote_dir ?? '/home/{username}/wimap-captures');
  const paths = {
    log_to_file_sync: path(bins.log_to_file_sync ?? '/home/{username}/wifi5300-supplementary-sync-v1.0/netlink/log_to_file_sync'),
    random_packets: path(bins.random_packets ?? '/home/{username}/linux-80211n-csitool-supplementary-master/injection/random_packets'),
    log_to_file_sync_fallback: dir + '/bin/log_to_file_sync'
  };
  return { dir, captureDir, paths, port, url: 'http://' + target.ip + ':' + port,
    ssh: { host: target.ip, port: sshPort, username, password, readyTimeout: 35000, authHandler: ['password'] } };
}

export function askpassFile(password) {
  return { bytes: Buffer.from("#!/bin/sh\nprintf '%s\\n' " + quote(password) + "\n"), mode: 0o700 };
}

export async function ensureReceiver(cfg, executable, install) {
  if (await executable(cfg.paths.log_to_file_sync)) return cfg.paths.log_to_file_sync;
  await install(cfg.paths.log_to_file_sync_fallback);
  return cfg.paths.log_to_file_sync_fallback;
}

async function health(url) {
  try {
    const response = await fetch(url + '/health', { signal: AbortSignal.timeout(1500), redirect: 'error' });
    if (response.ok) return await response.json();
  } catch { /* An offline agent is the normal first-deploy case. */ }
  return null;
}

function execRemote(client, command, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { client.destroy(); reject(new Error('Remote command timed out')); }, timeout);
    client.exec(command, (error, stream) => {
      if (error) { clearTimeout(timer); reject(error); return; }
      let output = '';
      const collect = chunk => { output = (output + chunk).slice(-8192); };
      stream.on('data', collect);
      stream.stderr.on('data', collect);
      stream.on('error', reject);
      stream.on('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve(output);
        else reject(new Error('SSH command failed (' + (signal || code) + '): ' + output.trim()));
      });
    });
  });
}

async function upload(client, path, bytes) {
  const sftp = await new Promise((resolve, reject) =>
    client.sftp((error, s) => error ? reject(error) : resolve(s)));
  try {
    await new Promise((resolve, reject) =>
      sftp.writeFile(path, bytes, { flag: 'wx', mode: 0o600 }, error => error ? reject(error) : resolve()));
  } finally { sftp.end(); }
}

// Check the locked PID file and executable arguments before signalling a process.
const stopAgent = `import fcntl, os, signal, sys, time
script, pidfile, emergency = sys.argv[1:]
if not os.path.isfile(pidfile): sys.exit(0)
with open(pidfile) as f:
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        sys.exit(0)
    except BlockingIOError: pass
    pid = int(f.read().strip())
    signals = [signal.SIGTERM, signal.SIGKILL] if emergency == 'yes' else [signal.SIGTERM]
    for sig in signals:
        with open('/proc/%d/cmdline' % pid, 'rb') as args:
            argv = args.read().split(b'\\0')
        if len(argv) < 2 or argv[1] != os.fsencode(script): sys.exit('Agent PID mismatch')
        os.kill(pid, sig)
        for i in range(80):
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                sys.exit(0)
            except BlockingIOError: time.sleep(.1)
    sys.exit('Agent did not stop')`;

async function deploy(target, localAgentPath, options, emergency) {
  const cfg = resolveSettings(target, options.defaults);
  const bytes = await readFile(localAgentPath);
  const sha = createHash('sha256').update(bytes).digest('hex');
  const current = await health(cfg.url);
  // Phase 1 agents expose the script digest as their complete deployment identity.
  if (!emergency && current?.ok && current.script_sha256 === sha && !current.paths) return { ...current, deployed: false };
  const client = new ssh2.Client();
  const script = cfg.dir + '/wimap_agent.py';
  const staged = cfg.dir + '/.upload-' + randomUUID() + '.py';
  try {
    await new Promise((resolve, reject) => client.once('ready', resolve).on('error', reject).connect(cfg.ssh));
    const timer = setTimeout(() => client.destroy(), 60000);
    try {
      const remote = command => execRemote(client, command);
      await remote('umask 077 && mkdir -p -- ' + [cfg.dir + '/tmp', cfg.dir + '/bin'].map(quote).join(' '));
      const executable = async path => (await remote('if test -f ' + quote(path) + ' && test -x ' + quote(path) +
        '; then echo yes; fi')).trim() === 'yes';
      async function install(path, content, mode, expected) {
        const temp = cfg.dir + '/.upload-' + randomUUID();
        await upload(client, temp, content);
        try {
          const digest = (await remote('sha256sum -- ' + quote(temp))).split(/\s+/)[0];
          if (digest !== expected) throw new Error('Staged upload failed SHA-256 verification');
          await remote('umask 077 && chmod ' + mode.toString(8) + ' -- ' + quote(temp) + ' && mv -fT -- ' + quote(temp) + ' ' + quote(path));
        } finally { await remote('rm -f -- ' + quote(temp)); }
      }
      const rx = await ensureReceiver(cfg, executable, async path => {
        if (await executable(path) && (await remote('sha256sum -- ' + quote(path))).split(/\s+/)[0] === loggerSha256) return;
        await install(path, await readFile(loggerFile), 0o755, loggerSha256);
      });
      const helper = askpassFile(cfg.ssh.password), helperPath = cfg.dir + '/.askpass.sh';
      await install(helperPath, helper.bytes, helper.mode, createHash('sha256').update(helper.bytes).digest('hex'));
      const args = ['--host', '0.0.0.0', '--port', cfg.port, '--pid-file', cfg.dir + '/agent.pid',
        '--tmp-dir', cfg.dir + '/tmp', '--capture-dir', cfg.captureDir, '--rx-bin', rx, '--tx-bin', cfg.paths.random_packets];
      if (!emergency && current?.script_sha256 === sha && current.paths?.rx === rx &&
          current.paths.tx === cfg.paths.random_packets && current.capture_dir === cfg.captureDir &&
          current.askpass_path === helperPath) return { ...current, deployed: false };
      await upload(client, staged, bytes);
      // Compile in memory before replacing a working deployment.
      await execRemote(client, 'python3 -c ' + quote('import sys; compile(open(sys.argv[1], "rb").read(), sys.argv[1], "exec")') + ' ' + quote(staged));
      await execRemote(client, 'python3 -c ' + quote(stopAgent) + ' ' +
        [script, cfg.dir + '/agent.pid', emergency ? 'yes' : 'no'].map(quote).join(' '));
      await execRemote(client, 'mv -fT -- ' + quote(staged) + ' ' + quote(script));
      if (emergency) {
        await execRemote(client, 'SUDO_ASKPASS=' + quote(helperPath) + ' python3 -c ' + quote('import runpy,sys; runpy.run_path(sys.argv[1])["clear_orphans"]()') + ' ' + quote(script));
      }
      await execRemote(client, 'export SUDO_ASKPASS=' + quote(helperPath) + '; nohup python3 ' + [script, ...args].map(quote).join(' ') +
        ' </dev/null >>' + quote(cfg.dir + '/agent.log') + ' 2>&1 &');
    } finally { clearTimeout(timer); }
  } finally { client.end(); }
  const deadline = Date.now() + (options.pollTimeoutMs ?? 15000);
  do {
    const result = await health(cfg.url);
    if (result?.ok && result.script_sha256 === sha) return { ...result, deployed: true };
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error('Agent did not report the deployed SHA-256 at ' + cfg.url);
}

export function deployAndStartAgent(target, localAgentPath = agentFile, options = {}) {
  return deploy(target, localAgentPath, options, false);
}

export function emergencyCleanupRemote(target, options = {}) {
  return deploy(target, options.localAgentPath ?? agentFile, options, true);
}

export function deployFleet(devices, defaults = {}, options = {}) {
  return Promise.all(devices.map(async device => {
    try {
      const health = await deployAndStartAgent(device, options.localAgentPath, { ...options, defaults });
      return { ...health, device_id: device.id, ok: true };
    } catch (error) {
      return { device_id: device.id, ok: false, error: error.message };
    }
  }));
}
