import { randomUUID } from 'node:crypto';
import { defaultPlan, devicesFor, InputError, validatePlan } from './plan.js';
import { MockAdapter } from './adapters.js';
import { Acquisition } from './acquisition.js';

const conflict = message => new InputError(message, 409);

export class Workbench {
  constructor(options = {}) {
    const { plan = defaultPlan(), mode = 'mock', makeAdapter = device => new MockAdapter(device),
      clock = () => new Date() } = options;
    this.options = options;
    this.makeAdapter = makeAdapter;
    this.mode = mode;
    this.clock = clock;
    this.events = [];
    this.runs = [];
    this.sequence = 0;
    this.revision = 0;
    this.active = null;
    this.install(validatePlan(plan));
    this.log('system', 'Device registry initialized in ' + this.mode + ' mode.');
    if (options.configDir || options.fleet || options.profile || options.profiles || options.storePath || options.store) this.controls();
  }

  controls() { return this.acquisition ??= new Acquisition(this,this.options); }
  detectOrphans() { return this.controls().detectOrphans(); }
  clearOrphans() { return this.controls().clearOrphans(); }
  tagRun(id, tag) { return this.controls().tag(id,tag); }
  resetNic(id) { return this.controls().reset([id]); }
  resetRecommended() { return this.controls().reset(this.controls().prompt?.nodes ?? []); }
  dismissPrompt() { this.controls().dismiss(); }

  install(plan) {
    const nodes = devicesFor(plan).map(device => ({
      device, adapter: this.makeAdapter(device), status: 'online', detail: ''
    }));
    this.plan = plan;
    this.nodes = nodes;
    this.phase = 'idle';
    this.revision++;
    for (const { device } of nodes) this.log(device.id, device.label + ' registered.', 'success');
  }

  log(source, message, level = 'info') {
    this.events.unshift({ id: ++this.sequence, at: this.clock().toISOString(), source, message, level });
    if (this.events.length > 250) this.events.pop();
  }

  expect(...allowed) {
    if (!allowed.includes(this.phase)) throw conflict('Action unavailable while the workbench is ' + this.phase + '.');
  }

  applyPlan(plan, revision) {
    this.expect('idle', 'synced', 'configured', 'ready');
    if (revision !== this.revision) throw conflict('The plan has changed. Reopen the editor to load the latest version.');
    const valid = validatePlan(plan);
    if (this.acquisition?.managed) {
      this.acquisition.managed = false;
      this.acquisition.selected = null;
      this.acquisition.targetIndex = null;
      this.acquisition.retakeIndex = null;
      this.mode = 'mock';
    }
    this.install(valid);
    this.log('plan', 'Experiment plan applied. Push parameters to the registered devices.');
  }

  nextIndex() {
    if (this.acquisition?.managed) return this.acquisition.next();
    const [first, last] = this.plan.index_range;
    const used = new Set(this.runs.filter(run => run.metadata.experiment_batch === this.plan.experiment_batch &&
      run.metadata.task === this.plan.task).map(run => run.sample_index));
    let next = first;
    while (used.has(next)) next++;
    return next <= last ? next : null;
  }

  async fanout(nodes, action, success, perform) {
    const results = await Promise.all(nodes.map(async node => {
      try {
        const result = await perform(node);
        node.status = success;
        node.detail = result?.detail || '';
        this.log(node.device.id, node.detail || action + ' acknowledged.', 'success');
        return true;
      } catch (error) {
        node.status = 'error';
        node.detail = error.message || String(error);
        this.log(node.device.id, action + ' failed: ' + node.detail, 'error');
        return false;
      }
    }));
    return results.every(Boolean);
  }

  async prepare(action) {
    const push = action === 'configure';
    if (push) this.expect('idle', 'configured', 'ready');
    else this.expect('configured', 'ready');
    if (!this.nodes.length) throw conflict('Enable WiFi or robot to register an acquisition device.');
    this.phase = push ? 'configuring' : 'checking';
    const ok = await this.fanout(this.nodes, push ? 'Parameter push' : 'Pre-flight', push ? 'configured' : 'ready',
      node => push ? node.adapter.configure(structuredClone(node.device), structuredClone(this.plan)) : node.adapter.preflight());
    this.phase = ok ? (push ? 'configured' : 'ready') : (push ? 'idle' : 'configured');
    if (!ok) throw conflict('Some devices failed. See the event log and retry.');
    this.log('control', push ? 'Parameters pushed to all devices.' : 'Pre-flight passed. Devices are ready.', 'success');
  }

  async start() {
    this.expect('ready');
    const index = this.nextIndex();
    if (index === null) throw conflict('The index range is complete. Apply a new range to continue.');
    const id = randomUUID();
    this.active = { id, sample_index: index, started_at: this.clock().toISOString(),
      stopped_at: null, directory: 'raw/' + id + '/sample-' + String(index).padStart(3, '0'),
      metadata: structuredClone(this.plan), artifacts: new Map(), aborted: false };
    this.phase = 'starting';
    const ok = await this.fanout(this.nodes, 'Start trigger', 'recording', node => node.adapter.start(this.trigger()));
    if (!ok) {
      this.active.aborted = true;
      this.log('control', 'Start failed. Stopping all participants before releasing the index.', 'error');
      await this.finish();
      throw conflict('Start failed. Check the device log and run pre-flight again.');
    }
    this.phase = 'recording';
    this.log('control', 'Synchronized start issued for sample ' + index + '.', 'success');
  }

  trigger() {
    const { id, sample_index, started_at, stopped_at, directory } = this.active;
    return { id, sample_index, started_at, stopped_at, directory };
  }

  async finish() {
    const run = this.active;
    this.phase = 'stopping';
    run.stopped_at ??= this.clock().toISOString();
    const pending = this.nodes.filter(node => !run.artifacts.has(node.device.id));
    const ok = await this.fanout(pending, 'Stop trigger', run.aborted ? 'configured' : 'ready', async node => {
      const artifact = await node.adapter.stop(this.trigger());
      run.artifacts.set(node.device.id, artifact);
    });
    if (!ok) {
      this.phase = 'stop-failed';
      throw conflict('A device has not confirmed stop. Retry stop to finish this run.');
    }
    if (!run.aborted) {
      this.runs.unshift({ ...this.trigger(), mode: this.mode, metadata: run.metadata,
        artifacts: this.nodes.map(node => run.artifacts.get(node.device.id)) });
      this.log('control', 'Sample ' + run.sample_index + ' completed. Artifact manifest generated.', 'success');
    }
    this.active = null;
    this.phase = run.aborted ? 'configured' : 'ready';
  }

  async command(action, options = {}) {
    const c = this.acquisition;
    if (c?.managed) {
      c.requireSelection();
      if (['deploy','configure','setup','preflight'].includes(action)) return c.prepare(action);
      if (action === 'start') return c.start();
      if (action === 'stop' && this.phase === 'stop-failed') return c.finish(this.active,options?.ssh_fallback === true);
      if (action === 'abort' || action === 'stop') return c.abort();
      throw new InputError('Unknown acquisition command.',404);
    }
    if (['configure', 'preflight'].includes(action)) return this.prepare(action);
    if (action === 'start') return this.start();
    if (action === 'stop') {
      this.expect('recording', 'stop-failed');
      return this.finish();
    }
    throw new InputError('Unknown acquisition command.', 404);
  }

  snapshot() {
    if (this.acquisition?.managed) return this.acquisition.snapshot();
    return { mode: this.mode, revision: this.revision, phase: this.phase, plan: this.plan,
      devices: this.nodes.map(({ device, status, detail }) => ({ ...device, status, detail })),
      active: this.active ? this.trigger() : null, next_index: this.nextIndex(),
      history: this.runs.map(({ id, mode, sample_index, started_at, stopped_at, metadata, artifacts }) =>
        ({ id, mode, sample_index, started_at, stopped_at, batch: metadata.experiment_batch, task: metadata.task, files: artifacts.length })),
      events: this.events };
  }
}
