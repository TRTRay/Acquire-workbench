import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createWorkbenchServer } from '../server.js';

const template = JSON.parse(readFileSync(new URL('../examples/template.json', import.meta.url)));

test('UI assets, plan import, acquisition commands and manifest through the HTTP entry point', async t => {
  const server = createWorkbenchServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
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
