import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request as httpRequest } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWorkbenchServer } from '../server.js';

const template = JSON.parse(readFileSync(new URL('../examples/template.json', import.meta.url)));

async function listen(t) {
  const server = createWorkbenchServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server;
}

test('health reports the serving port and PID without changing workbench state', async t => {
  const server = await listen(t);
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;
  const state = await (await fetch(base + '/api/state')).json();
  const response = await fetch(base + '/healthz');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await response.json(), { ok: true, port, pid: process.pid });
  assert.deepEqual(await (await fetch(base + '/api/state')).json(), state);
});

test('mutating requests validate the origin against the incoming Host and protocol', async t => {
  const server = await listen(t);
  async function configure(headers) {
    const req = httpRequest({ hostname: '127.0.0.1', port: server.address().port,
      path: '/api/commands/configure', method: 'POST', headers });
    const response = once(req, 'response');
    req.end();
    const [res] = await response;
    res.resume();
    return res.statusCode;
  }
  for (const host of ['100.93.55.50:4178', 'win:4178', 'win.tailbf14fe.ts.net:4178', 'localhost:4178', '127.0.0.1:4178']) {
    assert.equal(await configure({ Host: host, Origin: 'http://' + host }), 200, host);
  }
  const forwarded = { Host: 'win:4178', 'X-Forwarded-Proto': 'https' };
  assert.equal(await configure({ ...forwarded, Origin: 'https://win:4178' }), 200);
  assert.equal(await configure({ ...forwarded, Origin: 'http://win:4178' }), 403);
  for (const origin of ['http://evil.example', 'http://win:4179', 'https://win:4178', 'null', '']) {
    assert.equal(await configure({ Host: 'win:4178', Origin: origin }), 403, origin);
  }
});

test('standalone server uses HOST and accepts a CLI port override', async t => {
  // Run the actual entry point against an isolated installation, never the operator's fleet/state.
  const dir=mkdtempSync(join(tmpdir(),'wimap-launch-test-'));
  for(const path of ['server.js','package.json','src','configs','examples'])cpSync(new URL('../'+path,import.meta.url),join(dir,path),{recursive:true});
  symlinkSync(fileURLToPath(new URL('../node_modules',import.meta.url)),join(dir,'node_modules'),process.platform==='win32'?'junction':'dir');
  const fleetPath=join(dir,'configs','fleet.json'), fleet=JSON.parse(readFileSync(fleetPath,'utf8'));
  const probes=[];
  for(const d of fleet.devices) {
    const probe=createServer((req,res)=>res.end('{"ok":true}'));
    probe.listen(0,'127.0.0.1');await once(probe,'listening');probes.push(probe);
    Object.assign(d,{ip:'127.0.0.1',username:'test',agent_port:probe.address().port});
  }
  writeFileSync(fleetPath,JSON.stringify(fleet));
  const child = spawn(process.execPath, [join(dir,'server.js'), '--port=0'], {
    env: { ...process.env, HOST: 'localhost', PORT: 'invalid' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  const exited = once(child, 'exit');
  let diagnostic='';child.stderr.on('data',chunk=>diagnostic+=chunk);
  t.after(async () => {
    child.kill(); await exited;
    await Promise.all(probes.map(probe=>new Promise(resolve=>{probe.close(resolve);probe.closeAllConnections();})));
    rmSync(dir,{recursive:true,force:true});
  });
  const first = await Promise.race([once(child.stdout, 'data'), exited]);
  const match = /http:\/\/localhost:(\d+)/.exec(String(first[0]));
  assert.ok(match, 'server should listen on the configured host and an ephemeral port: '+diagnostic);
  assert.deepEqual(await (await fetch(match[0] + '/healthz')).json(), { ok: true, port: Number(match[1]), pid: child.pid });
});

test('standalone server exits promptly on EADDRINUSE without waiting on orphan probes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wimap-eaddrinuse-test-'));
  for (const path of ['server.js', 'package.json', 'src', 'configs', 'examples']) {
    cpSync(new URL('../' + path, import.meta.url), join(dir, path), { recursive: true });
  }
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const fleetPath = join(dir, 'configs', 'fleet.json');
  const fleet = JSON.parse(readFileSync(fleetPath, 'utf8'));
  fleet.devices.forEach((d, i) => Object.assign(d, { ip: '192.0.2.' + (i + 1), username: 'test', agent_port: 8765 }));
  writeFileSync(fleetPath, JSON.stringify(fleet));
  const blocker = createServer((req, res) => res.end());
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  let child = null;
  t.after(async () => {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    await new Promise(resolve => { blocker.close(resolve); blocker.closeAllConnections?.(); });
    rmSync(dir, { recursive: true, force: true });
  });
  const started = Date.now();
  child = spawn(process.execPath, [join(dir, 'server.js'), '--port=' + blocker.address().port], {
    env: { ...process.env, HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'exit');
  const elapsed = Date.now() - started;
  assert.equal(code, 1, 'expected exit code 1 on EADDRINUSE: ' + stderr);
  assert.match(stderr, /EADDRINUSE/);
  assert.ok(elapsed < 4000, 'expected fast exit on EADDRINUSE, took ' + elapsed + 'ms');
});

test('the launcher parses in Windows PowerShell', { skip: process.platform !== 'win32' }, () => {
  const script = fileURLToPath(new URL('../scripts/acquire-ctl.ps1', import.meta.url));
  const check = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$e=$null; [void][Management.Automation.Language.Parser]::ParseFile($env:LAUNCHER_SCRIPT,[ref]$null,[ref]$e); if($e){$e; exit 1}'],
  { env: { ...process.env, LAUNCHER_SCRIPT: script }, encoding: 'utf8' });
  assert.equal(check.status, 0, check.error?.message ?? check.stdout + check.stderr);
});

test('the macOS/POSIX launcher scripts parse in bash', { skip: process.platform === 'win32' }, () => {
  for (const rel of ['../scripts/acquire-ctl.sh', '../acquire']) {
    const script = fileURLToPath(new URL(rel, import.meta.url));
    const check = spawnSync('/bin/bash', ['-n', script], { encoding: 'utf8' });
    assert.equal(check.status, 0, rel + ': ' + (check.error?.message ?? check.stdout + check.stderr));
  }
});

test('acquire script restarts previous instance cleanly and stops on demand', { skip: process.platform === 'win32' }, async t => {
  const probe = createServer((req, res) => res.end());
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  const ctlDir = mkdtempSync(join(tmpdir(), 'wimap-acquire-ctl-test-'));
  const acquirePath = fileURLToPath(new URL('../acquire', import.meta.url));
  const env = { ...process.env, WIMAP_CTL_DIR: join(ctlDir, 'state'), WIMAP_LOG_DIR: join(ctlDir, 'logs') };
  delete env.PORT;
  delete env.WIMAP_PORT;
  t.after(() => {
    spawnSync(acquirePath, ['stop', '--port', String(port)], { env, encoding: 'utf8' });
    rmSync(ctlDir, { recursive: true, force: true });
  });

  const first = spawnSync(acquirePath, ['--port', String(port)], { env, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const h1 = await (await fetch('http://127.0.0.1:' + port + '/healthz')).json();
  assert.equal(h1.ok, true);
  assert.equal(h1.port, port);
  assert.ok(h1.pid > 0);

  const second = spawnSync(acquirePath, ['--port', String(port)], { env, encoding: 'utf8' });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const h2 = await (await fetch('http://127.0.0.1:' + port + '/healthz')).json();
  assert.equal(h2.ok, true);
  assert.equal(h2.port, port);
  assert.notEqual(h2.pid, h1.pid);
  assert.throws(() => process.kill(h1.pid, 0), /ESRCH/);

  const stopped = spawnSync(acquirePath, ['stop', '--port', String(port)], { env, encoding: 'utf8' });
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.throws(() => process.kill(h2.pid, 0), /ESRCH/);
  await assert.rejects(() => fetch('http://127.0.0.1:' + port + '/healthz'));
});

test('UI assets, plan import, acquisition commands and manifest through the HTTP entry point', async t => {
  const server = await listen(t);
  const request = (path, opts) => fetch('http://127.0.0.1:' + server.address().port + path, opts);
  for (const path of ['/', '/styles.css', '/app.js','/ui.js','/topology.js','/editor.js','/configs.js','/console.js','/favicon.svg']) {
    const r = await request(path);
    assert.equal(r.status, 200);
    assert.ok((await r.text()).length > 0);
  }
  assert.equal((await request('/server.js')).status, 404);
  assert.equal((await request('/api/commands/start', { method: 'POST' })).status, 409);
  const validate = await request('/api/validate', { method: 'POST', body: JSON.stringify(template) });
  assert.deepEqual(await validate.json(), template);
  const state = await (await request('/api/state')).json();
  const put = body => request('/api/plan', { method: 'PUT', body: JSON.stringify(body) });
  assert.equal((await put({ revision: state.revision, plan: {} })).status, 400);
  assert.equal((await put({ revision: state.revision, plan: template })).status, 200);
  assert.equal((await put({ revision: state.revision, plan: template })).status, 409);
  assert.equal((await request('/api/commands/configure', { method: 'POST', headers: { Origin: 'https://elsewhere.example' } })).status, 403);
  for (const action of ['configure','preflight','start','stop']) {
    assert.equal((await request('/api/commands/' + action, { method: 'POST' })).status, 200);
  }
  const final = await (await request('/api/state')).json();
  assert.equal(final.next_index, 2);
  assert.equal(final.history.length, 1);
  const manifest = await (await request('/api/runs/' + final.history[0].id)).json();
  assert.deepEqual(manifest.metadata, template);
  assert.equal(manifest.artifacts.length, 4);
  assert.ok(manifest.artifacts.every(a => a.simulated));
});
