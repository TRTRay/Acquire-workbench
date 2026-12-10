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
  for (const host of ['100.93.55.50:4173', 'win:4173', 'win.tailbf14fe.ts.net:4173', 'localhost:4173', '127.0.0.1:4173']) {
    assert.equal(await configure({ Host: host, Origin: 'http://' + host }), 200, host);
  }
  const forwarded = { Host: 'win:4173', 'X-Forwarded-Proto': 'https' };
  assert.equal(await configure({ ...forwarded, Origin: 'https://win:4173' }), 200);
  assert.equal(await configure({ ...forwarded, Origin: 'http://win:4173' }), 403);
  for (const origin of ['http://evil.example', 'http://win:4174', 'https://win:4173', 'null', '']) {
    assert.equal(await configure({ Host: 'win:4173', Origin: origin }), 403, origin);
  }
});

test('standalone server uses HOST and accepts a CLI port override', async t => {
  // Run the actual entry point against an isolated installation, never the operator's fleet/state.
  const dir=mkdtempSync(join(tmpdir(),'wimap-launch-test-'));
  for(const path of ['server.js','package.json','src','configs','examples'])cpSync(new URL('../'+path,import.meta.url),join(dir,path),{recursive:true});
  symlinkSync(fileURLToPath(new URL('../node_modules',import.meta.url)),join(dir,'node_modules'),'junction');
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

test('the launcher parses in Windows PowerShell', { skip: process.platform !== 'win32' }, () => {
  const script = fileURLToPath(new URL('../scripts/acquire-ctl.ps1', import.meta.url));
  const check = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$e=$null; [void][Management.Automation.Language.Parser]::ParseFile($env:LAUNCHER_SCRIPT,[ref]$null,[ref]$e); if($e){$e; exit 1}'],
  { env: { ...process.env, LAUNCHER_SCRIPT: script }, encoding: 'utf8' });
  assert.equal(check.status, 0, check.error?.message ?? check.stdout + check.stderr);
});

test('UI assets, plan import, acquisition commands and manifest through the HTTP entry point', async t => {
  const server = await listen(t);
  const request = (path, opts) => fetch('http://127.0.0.1:' + server.address().port + path, opts);
  for (const path of ['/', '/styles.css', '/app.js','/ui.js','/topology.js','/editor.js','/favicon.svg']) {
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
