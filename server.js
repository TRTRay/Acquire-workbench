import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Workbench } from './src/workbench.js';
import { InputError, validatePlan } from './src/plan.js';

const assets = new Map(Object.entries({
  '/': 'text/html', '/styles.css': 'text/css', '/app.js': 'text/javascript', '/ui.js': 'text/javascript',
  '/topology.js': 'text/javascript', '/editor.js': 'text/javascript', '/favicon.svg': 'image/svg+xml'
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

export function createWorkbenchServer(workbench = new Workbench()) {
  return createServer(async (request, response) => {
    const send = (status, data, type = 'application/json') => {
      response.writeHead(status, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff' });
      response.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      if (request.method === 'GET') {
        if (path === '/healthz') return send(200, { ok: true, port: request.socket.localPort, pid: process.pid });
        if (path === '/api/state') return send(200, workbench.snapshot());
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
        if (request.method === 'POST' && path === '/api/validate') {
          return send(200, validatePlan(await readJson(request)));
        }
        if (request.method === 'PUT' && path === '/api/plan') {
          const body = await readJson(request);
          workbench.applyPlan(body?.plan, body?.revision);
          return send(200, workbench.snapshot());
        }
        if (request.method === 'POST' && path.startsWith('/api/commands/')) {
          await workbench.command(path.slice('/api/commands/'.length));
          return send(200, workbench.snapshot());
        }
      }
      throw new InputError('Not found.', 404);
    } catch (error) {
      if (!(error instanceof InputError)) console.error(error);
      send(error.status || 500, { error: error.status ? error.message : 'Internal server error.' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { port: { type: 'string' } } });
  const input = values.port ?? process.env.PORT ?? '4173';
  const port = Number(input);
  if (!/^\d+$/.test(input) || !Number.isInteger(port) || port > 65535) {
    throw new Error('PORT or --port must be an integer between 0 and 65535.');
  }
  const host = process.env.HOST || '127.0.0.1';
  const server = createWorkbenchServer();
  server.on('error', error => { console.error(error.message); process.exitCode = 1; });
  server.listen(port, host, () => {
    console.log('WiMap Acquire is running at http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + server.address().port);
  });
}
