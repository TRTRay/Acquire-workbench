import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HttpAgentAdapter } from '../src/agent-adapter.js';
import { resolveCredentials, deployAndStartAgent } from '../src/ssh-ops.js';
import { FrameCounter, LiveStreamSink } from '../src/stream-sink.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const record = Buffer.concat([Buffer.from([0, 213, 187]), Buffer.alloc(212, 0xce)]);
const dat = Buffer.concat([record, Buffer.from([0, 3, 0, 255, 10])]);
const binary = { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' };
const agentFile = fileURLToPath(new URL('../agent/wimap_agent.py', import.meta.url));
const python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wimap-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'rx.dat');
}

test('password credentials derive positive multiples of ten and honor explicit overrides', () => {
  for (const [octet, user] of [[10, 'wifi-1'], [80, 'wifi-8'], [130, 'wifi-13'], [250, 'wifi-25']]) {
    assert.deepEqual(resolveCredentials({ ip: '192.168.0.' + octet }), { username: user, password: '123456' });
  }
  for (const ip of ['192.168.0.0', '192.168.0.13', '192.168.0.260', '1.2.3', 'hostname']) {
    assert.throws(() => resolveCredentials({ ip }));
  }
  const device = { ip: '192.168.0.91', username: 'lab' };
  assert.deepEqual(resolveCredentials(device, { password: 'default' }), { username: 'lab', password: 'default' });
  assert.equal(resolveCredentials({ ...device, password: 'override' }, { password: 'default' }).password, 'override');
  assert.throws(() => resolveCredentials({ ...device, username: '' }), /username/);
  assert.throws(() => resolveCredentials({ ip: '192.168.0.10' }, { username_rule: 'unknown' }), /rule/);
});

test('matching agent SHA skips SSH deployment', async t => {
  const hash = sha(await readFile(agentFile));
  const base = await listen(t, (_, res) => res.end(JSON.stringify({ ok: true, script_sha256: hash })));
  const result = await deployAndStartAgent({ ip: '127.0.0.1', username: 'tester', agent_port: +new URL(base).port });
  assert.deepEqual(result, { ok: true, script_sha256: hash, deployed: false });
});

test('Intel 5300 records survive single-byte and every possible two-chunk split', () => {
  const input = Buffer.concat([dat, Buffer.from([0, 213, 187, 1])]);
  for (let split = 0; split <= input.length; split++) {
    const frames = new FrameCounter();
    frames.push(input.subarray(0, split));
    frames.push(input.subarray(split));
    assert.equal(frames.packet_count, 2);
    assert.equal(frames.truncated_tail_bytes, 4);
  }
  const frames = new FrameCounter();
  for (const byte of dat) frames.push(Buffer.from([byte]));
  assert.equal(frames.packet_count, 2);
  assert.equal(frames.truncated_tail_bytes, 0);
  frames.push(Buffer.from([0]));
  assert.equal(frames.truncated_tail_bytes, 1);
});

test('interrupted HTTP stream resumes at committed bytes with independent 500ms buckets', { timeout: 5000 }, async t => {
  const localPath = await scratch(t);
  const offsets = [];
  let connection, time = 0;
  const input = Buffer.concat([dat, Buffer.from([0])]);
  const baseUrl = await listen(t, (req, res) => {
    const offset = Number(new URL(req.url, 'http://localhost').searchParams.get('offset'));
    offsets.push(offset);
    res.writeHead(200, binary);
    if (offset === 0) {
      connection = res;
      res.write(input.subarray(0, 100));
    } else {
      time = 1020;
      res.end(input.subarray(offset));
    }
  });
  const sink = new LiveStreamSink({ baseUrl, runId: 'one', localPath, clock: () => time, retryMs: 2 }).start();
  t.after(() => sink.cancel());
  await sink.ready;
  while (sink.stats().bytes_received < 100) await delay(2);
  connection.destroy();
  const stats = await sink.done;
  assert.deepEqual(offsets, [0, 100]);
  assert.deepEqual(await readFile(localPath), input);
  assert.equal(stats.dat_sha256, sha(input));
  assert.equal(stats.reconnects, 1);
  assert.equal(stats.packet_count, 2);
  assert.equal(stats.truncated_tail_bytes, 1);
  assert.equal(stats.instantaneous_hz, 4);
  assert.deepEqual(stats.timeline_buckets, [
    { t_ms: 0, packets: 0, bytes: 100 }, { t_ms: 500, packets: 0, bytes: 0 },
    { t_ms: 1000, packets: 2, bytes: input.length - 100 }
  ]);
});

async function fakeAgent(t) {
  const fixture = { calls: [], bad: null, live: null };
  const csv = 'seq,offset\r\n1,0\r\n', meta = '{"start_ns":1790000000000000001}\n';
  const baseUrl = await listen(t, async (req, res) => {
    const path = req.url.split('?')[0];
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    fixture.calls.push({ path, body });
    let data = { ok: true, utc_ms: 107 };
    if (path === '/setup') data.verified_nic = body;
    if (path === '/preflight' && fixture.bad === 'nic') {
      res.statusCode = 409;
      data = { ok: false, error: 'Wrong NIC channel' };
    }
    if (path === '/start') data.ready = body.role === 'rx' && fixture.bad !== 'ready';
    if (path.endsWith('/stream')) {
      res.writeHead(200, binary);
      res.write(dat.subarray(0, 11));
      fixture.live = res;
      return;
    }
    if (path === '/stop') {
      fixture.live?.end(dat.subarray(11));
      fixture.live = null;
      data = { ok: true, dat_path: '/captures/sample.dat', exit_code: 0, sidecars_ready: fixture.bad !== 'missing',
        dat_size: dat.length, dat_sha256: fixture.bad === 'stop' ? 'wrong' : sha(dat) };
    }
    if (path.endsWith('/sidecars')) data = { timestamps_csv: csv, meta_json: meta,
      dat_sha256: fixture.bad === 'sidecars' ? 'wrong' : sha(dat), dat_size: dat.length };
    if (path === '/abort') fixture.live?.end();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(data));
  });
  const device = { id: 'node-13', role: 'rx', ip: '127.0.0.1' };
  return { fixture, adapter: new HttpAgentAdapter(device, { baseUrl, timeoutMs: 2000 }), device, csv, meta };
}

test('real adapter contract configures, clocks, streams, verifies both hashes and saves verbatim sidecars', async t => {
  const { fixture, adapter, device, csv, meta } = await fakeAgent(t);
  const localPath = await scratch(t);
  const config = await adapter.configure(device, { experiment_batch: 'lab', task: 'walk', wifi: { channel: 64, bandwidth: 'HT20' } });
  assert.equal(config.verified_nic.channel, 64);
  await adapter.resetNic();
  for (const snapshot of [await adapter.health(), await adapter.preflight()]) {
    assert.equal(snapshot.remote_utc_ms, 107);
    assert.ok(snapshot.local_received_ms >= snapshot.local_sent_ms && snapshot.rtt_ms >= 0);
  }
  const trigger = { id: 'capture', sample_index: 1, localPath };
  assert.ok((await adapter.start(trigger)).ready);
  await adapter.status();
  await adapter.logs(10);
  const result = await adapter.stop(trigger);
  assert.deepEqual(await adapter.stop(trigger), result);
  assert.equal(result.packet_count, 2);
  assert.ok(result.sha256_ok);
  assert.deepEqual(await readFile(localPath), dat);
  assert.equal(await readFile(localPath + '.timestamps.csv', 'utf8'), csv);
  assert.equal(await readFile(localPath + '.meta.json', 'utf8'), meta);
  assert.deepEqual(fixture.calls.map(c => c.path), ['/setup', '/setup', '/health', '/preflight', '/start',
    '/runs/capture/stream', '/status', '/logs', '/stop', '/runs/capture/sidecars', '/runs/capture/cleanup']);
  assert.deepEqual(fixture.calls[4].body, { run_id: 'capture', role: 'rx', batch: 'lab', task: 'walk',
    sample_index: 1, attempt: 1, node_id: 'node-13' });
});

test('missing READY aborts the run, preflight errors propagate and a live stream can be aborted', async t => {
  const { adapter, fixture } = await fakeAgent(t);
  fixture.bad = 'nic';
  await assert.rejects(adapter.preflight(), /Wrong NIC/);
  fixture.bad = 'ready';
  await assert.rejects(adapter.start({ id: 'unready' }), /READY/);
  assert.deepEqual(fixture.calls.at(-1), { path: '/abort', body: { run_id: 'unready' } });
  fixture.bad = null;
  await adapter.start({ id: 'active', localPath: await scratch(t) });
  assert.ok((await adapter.abort('active')).ok);
  assert.equal(fixture.calls.at(-1).path, '/abort');
});

for (const failure of ['stop', 'sidecars', 'missing']) {
  test('failed ' + failure + ' verification preserves run state for retry', async t => {
    const { adapter, fixture } = await fakeAgent(t);
    await adapter.start({ id: 'retry', localPath: await scratch(t) });
    fixture.bad = failure;
    await assert.rejects(adapter.stop('retry'), /SHA-256|missing/);
    assert.equal(fixture.calls.some(c => c.path.endsWith('/cleanup')), false);
    fixture.bad = null;
    assert.equal((await adapter.stop('retry')).sha256_ok, true);
    assert.equal(fixture.calls.at(-1).path, '/runs/retry/cleanup');
  });
}

test('agent source compiles with Python and passes Python 3.4 grammar checks', () => {
  const code = 'import ast,sys; s=open(sys.argv[1],"rb").read(); compile(s,sys.argv[1],"exec"); ' +
    'ast.parse(s,feature_version=(3,4)) if sys.version_info >= (3,8) else None';
  const result = spawnSync(python, ['-c', code, agentFile], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});

test('Python handler sends complete DAT chunks and JSON even when socket writes are short', { timeout: 8000 }, async t => {
  const localPath = await scratch(t), source = localPath + '.fixture';
  const input = Buffer.concat(Array(750).fill(record));
  await writeFile(source, input);
  const fixture = [
    'import os,runpy,socket,sys,types',
    'if os.name == "nt": sys.modules["fcntl"] = types.ModuleType("fcntl")',
    'api = runpy.run_path(sys.argv[1])',
    'original = socket.SocketIO.write',
    'socket.SocketIO.write = lambda self,data: original(self,data[:601])',
    'class Handler(api["Handler"]):',
    '    def setup(self):',
    '        super().setup()',
    '        self.wfile.close()',
    '        self.wfile = self.connection.makefile("wb",self.wbufsize)', // Match Python 3.4.
    'run = types.SimpleNamespace(path=sys.argv[2],accepted=True,proc=types.SimpleNamespace(poll=lambda: 0))',
    'server = api["Server"](("127.0.0.1",0), Handler)',
    'server.agent = types.SimpleNamespace(run_for=lambda id: run,sidecars=lambda run: {"csv":"X"*150000})',
    'print(server.server_port,flush=True)',
    'server.serve_forever()'
  ].join('\n');
  const child = spawn(python, ['-B', '-c', fixture, agentFile, source], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  const [port] = await Promise.race([once(child.stdout, 'data'), exited]);
  const baseUrl = 'http://127.0.0.1:' + Number(String(port).trim());
  const sink = new LiveStreamSink({ baseUrl, runId: 'test', localPath }).start();
  const timer = setTimeout(() => sink.cancel(), 4000);
  try {
    const stats = await sink.done;
    assert.equal(stats.dat_sha256, sha(input));
    assert.equal(stats.packet_count, 750);
    assert.equal(stats.reconnects, 0);
    const sides = await (await fetch(baseUrl + '/runs/test/sidecars', { signal: AbortSignal.timeout(1500) })).json();
    assert.equal(sides.csv.length, 150000);
  } finally { clearTimeout(timer); sink.cancel(); }
});
