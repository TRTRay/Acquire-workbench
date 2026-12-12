import { createServer } from 'node:http';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Workbench } from './src/workbench.js';
import { InputError, validatePlan } from './src/plan.js';
import { fromExperimentDescriptor, toExperimentDescriptor } from './src/profile.js';
import { listScenarios, saveScenario } from './src/scenario.js';

const assets = new Map(Object.entries({
  '/': 'text/html', '/styles.css': 'text/css', '/app.js': 'text/javascript', '/ui.js': 'text/javascript',
  '/topology.js': 'text/javascript', '/editor.js': 'text/javascript', '/favicon.svg': 'image/svg+xml',
  '/console.js': 'text/javascript', '/configs.js': 'text/javascript'
}));

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 256 * 1024) throw new InputError('Plan exceeds 256 KiB.', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new InputError('Enter valid JSON.'); }
}

function checkOrigin(headers) {
  if (headers.origin === undefined) return;
  const protocol = (headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim().toLowerCase();
  if (['http', 'https'].includes(protocol) && headers.host && !/[\\/?#@,\s]/.test(headers.host)) {
    try {
      const expected = new URL(protocol + '://' + headers.host).origin;
      if (headers.origin.toLowerCase() === expected) return;
    } catch { /* Invalid Host header. */ }
  }
  throw new InputError('Unexpected request origin.', 403);
}

function decodeSegment(value) {
  try { return decodeURIComponent(value); }
  catch { throw new InputError('无效的 URL 编码'); }
}

export function createWorkbenchServer(workbench = new Workbench()) {
  return createServer(async (request, response) => {
    const send = (status, data, type = 'application/json') => {
      response.writeHead(status, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff' });
      response.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    try {
      const url = new URL(request.url, 'http://localhost'), path = url.pathname;
      const parts = path.split('/').slice(1);
      if (request.method === 'GET') {
        if (path === '/healthz') return send(200, { ok: true, port: request.socket.localPort, pid: process.pid });
        if (path === '/api/state') return send(200, workbench.snapshot());
        if (path === '/api/fleet') return send(200, workbench.controls().fleet);
        if (path === '/api/profiles') return send(200, [...workbench.controls().profiles.values()]);
        if (path === '/api/scenarios') return send(200, listScenarios(workbench.controls().scenarioDir));
        if (parts[0] === 'api' && parts[1] === 'devices' && parts.length === 4 && parts[3] === 'logs') {
          const node = workbench.controls().node(parts[2]);
          const lines = Number(url.searchParams.get('lines') ?? 200);
          if (!Number.isInteger(lines) || lines < 0 || lines > 1000) throw new InputError('Invalid log limit');
          return send(200, node.adapter.logs ? await node.adapter.logs(lines) : {lines:[]});
        }
        if (path.startsWith('/api/runs/')) {
          const run = workbench.runs.find(entry => entry.id === path.slice(10));
          if (!run) throw new InputError('Run not found.', 404);
          return send(200, run);
        }
        if (assets.has(path)) {
          const file = path === '/' ? '/index.html' : path;
          return send(200, await readFile(new URL('./public' + file, import.meta.url)), assets.get(path));
        }
      } else {
        checkOrigin(request.headers);
        const method = request.method;
        if (method === 'POST' && path === '/api/scenarios' || method === 'PUT' && parts.length === 3 && parts[0] === 'api' && parts[1] === 'scenarios') {
          return send(200, saveScenario(workbench.controls().scenarioDir,await readJson(request),method === 'PUT' ? decodeSegment(parts[2]) : undefined));
        } else if (method === 'POST' && path === '/api/experiments/import') {
          const { descriptor, options } = await readJson(request) ?? {};
          if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) throw new InputError('无效的导入选项');
          return send(200,fromExperimentDescriptor(descriptor,workbench.controls().fleet,options));
        } else if (method === 'POST' && path === '/api/experiments/export') {
          return send(200,toExperimentDescriptor(await readJson(request),workbench.controls().fleet));
        } else if (method === 'PUT' && path === '/api/fleet') {
          workbench.controls().putFleet(await readJson(request));
        } else if (method === 'POST' && path === '/api/profiles') {
          workbench.controls().putProfile(await readJson(request));
        } else if (parts[0] === 'api' && parts[1] === 'profiles' && parts.length === 3 && method === 'PUT') {
          workbench.controls().putProfile(await readJson(request),decodeSegment(parts[2]));
        } else if (parts[0] === 'api' && parts[1] === 'profiles' && parts.length === 3 && method === 'DELETE') {
          workbench.controls().removeProfile(decodeSegment(parts[2]));
        } else if (parts[0] === 'api' && parts[1] === 'profiles' && parts.length === 4 && parts[3] === 'select' && method === 'POST') {
          workbench.controls().select(decodeSegment(parts[2]));
        } else if (method === 'POST' && path === '/api/capture-mode') {
          const data = await readJson(request);
          workbench.controls().setMode(data?.mode,data?.target_index !== undefined ? data.target_index : data?.sample_index);
        } else if (method === 'POST' && path === '/api/devices/reset-recommended') {
          await workbench.resetRecommended();
        } else if (method === 'POST' && path === '/api/devices/reset-all-rx') {
          workbench.controls().requireSelection();
          await workbench.controls().reset(workbench.plan.wifi.rx_nodes);
        } else if (parts[0] === 'api' && parts[1] === 'devices' && parts.length === 4 && parts[3] === 'reset-nic' && method === 'POST') {
          await workbench.resetNic(parts[2]);
        } else if (parts[0] === 'api' && parts[1] === 'runs' && parts.length === 4 && parts[3] === 'tag' && method === 'PATCH') {
          return send(200, workbench.tagRun(parts[2],await readJson(request)));
        } else if (path === '/api/prompt/dismiss' && method === 'POST') {
          workbench.dismissPrompt();
        } else if (path === '/api/orphans/clear' && method === 'POST') {
          await workbench.clearOrphans();
        } else if (method === 'POST' && path === '/api/validate') {
          return send(200, validatePlan(await readJson(request)));
        } else if (method === 'PUT' && path === '/api/plan') {
          const body = await readJson(request);
          workbench.applyPlan(body?.plan, body?.revision);
        } else if (method === 'POST' && path.startsWith('/api/commands/')) {
          const hasBody = Number(request.headers['content-length']) > 0 || request.headers['transfer-encoding'];
          const args = hasBody ? await readJson(request) : {};
          await workbench.command(path.slice('/api/commands/'.length),args);
        } else {
          throw new InputError('Not found.', 404);
        }
        return send(200, workbench.snapshot());
      }
      throw new InputError('Not found.', 404);
    } catch (error) {
      if (!(error instanceof InputError)) console.error(error);
      send(error.status || 500, { error: error.status ? error.message : 'Internal server error.' });
    }
  });
}

function isDirectEntry(argv1) {
  if (!argv1) return false;
  const direct = pathToFileURL(resolve(argv1)).href;
  if (import.meta.url === direct) return true;
  try { return import.meta.url === pathToFileURL(realpathSync(argv1)).href; }
  catch { return false; }
}

if (isDirectEntry(process.argv[1])) {
  const { values } = parseArgs({ options: { port: { type: 'string' } } });
  const input = values.port ?? process.env.PORT ?? '4178';
  const port = Number(input);
  if (!/^\d+$/.test(input) || !Number.isInteger(port) || port > 65535) {
    throw new Error('PORT or --port must be an integer between 0 and 65535.');
  }
  const host = process.env.HOST || '127.0.0.1';
  const local = path => fileURLToPath(new URL(path,import.meta.url));
  const workbench = new Workbench({ configDir: local('./configs/'), captureDir: local('./captures/'),
    storePath: local('./state/workbench-state.json') });
  const server = createWorkbenchServer(workbench);
  server.on('error', error => { console.error(error.message); process.exitCode = 1; });
  server.listen(port, host, () => {
    workbench.detectOrphans().catch(e => console.error(e.message));
    console.log('WiMap Acquire is running at http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + server.address().port);
  });
  let shuttingDown = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const force = setTimeout(() => process.exit(0), 3000);
      force.unref();
      server.close(() => process.exit(0));
      server.closeIdleConnections?.();
    });
  }
}
