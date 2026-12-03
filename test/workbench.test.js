import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defaultPlan, devicesFor, validatePlan } from '../src/plan.js';
import { MockAdapter } from '../src/adapters.js';
import { Workbench } from '../src/workbench.js';

const fixture = JSON.parse(readFileSync(new URL('../examples/template.json', import.meta.url)));
const ready = async bench => { await bench.command('configure'); await bench.command('preflight'); };

test('canonical template round-trips including unhandled modalities and extension fields', () => {
  const plan = { ...fixture, calibration: { room: 'A' } };
  const bench = new Workbench({ plan });
  assert.deepEqual(bench.snapshot().plan, plan);
  assert.notEqual(bench.plan, plan);
  assert.deepEqual(bench.snapshot().devices.map(d => d.id), ['wifi.tx', 'wifi.rx.rx1', 'wifi.rx.rx2', 'robot']);
});

test('plan validation rejects invalid ranges, coordinates, rates and duplicate modalities', () => {
  const p = defaultPlan();
  for (const bad of [
    { ...p, index_range: [3, 2] }, { ...p, index_range: [0, 1.1] }, { ...p, experiment_batch: '' },
    { ...p, modal: [] }, { ...p, modal: ['wifi','wifi'] }, { ...p, wifi: { ...p.wifi, sample_rate: 0 } },
    { ...p, wifi: { ...p.wifi, tx_position: [1,2] } }, { ...p, wifi: { ...p.wifi, rx_positions: {} } },
    { ...p, wifi: { ...p.wifi, rx_positions: { '../outside': [0,0,0] } } },
    { ...p, robot: { sample_rate: 1, velocity: -1 } }
  ]) assert.throws(() => validatePlan(bad));
  assert.equal(devicesFor(validatePlan({ ...p, modal: ['robot'], wifi: undefined })).length, 1);
});

test('gates start, applies changes transactionally and detects stale plan editors', async () => {
  const bench = new Workbench();
  await assert.rejects(bench.command('start'), /unavailable/);
  await assert.rejects(bench.command('preflight'), /unavailable/);
  const rev = bench.revision;
  assert.throws(() => bench.applyPlan({}, rev));
  assert.equal(bench.revision, rev);
  await ready(bench);
  bench.applyPlan({ ...bench.plan, modal: ['robot'] }, rev);
  assert.equal(bench.phase, 'idle');
  assert.throws(() => bench.applyPlan(fixture, rev), /changed/);
  assert.equal(bench.snapshot().devices.length, 1);
});

test('synchronized triggers, estimated counts, inclusive indices and immutable run metadata', async () => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const started = [], stopped = [];
  class Observed extends MockAdapter {
    async start(run) { started.push(run); await super.start(run); }
    async stop(run) { stopped.push(run); return super.stop(run); }
  }
  const plan = { ...defaultPlan(), index_range: [7, 8] };
  const bench = new Workbench({ plan, makeAdapter: d => new Observed(d), clock: () => new Date(now) });
  await ready(bench);
  const start = bench.command('start');
  await assert.rejects(bench.command('start'), /unavailable/);
  await start;
  assert.throws(() => bench.applyPlan(plan, bench.revision), /unavailable/);
  now += 2500;
  await bench.command('stop');
  assert.equal(new Set(started.map(r => r.started_at)).size, 1);
  assert.equal(new Set(stopped.map(r => r.stopped_at)).size, 1);
  assert.equal(new Set(stopped.map(r => r.id)).size, 1);
  assert.equal(started.length, 4);
  assert.equal(bench.runs[0].sample_index, 7);
  assert.deepEqual(bench.runs[0].artifacts.map(a => a.estimated_samples), [2500,2500,2500,25]);
  assert.equal(new Set(bench.runs[0].artifacts.map(a => a.path)).size, 4);
  assert.equal(bench.nextIndex(), 8);
  await bench.command('start'); await bench.command('stop');
  assert.equal(bench.nextIndex(), null);
  await assert.rejects(bench.command('start'), /range is complete/);
  bench.applyPlan({ ...plan, scenario: 'Changed' }, bench.revision);
  assert.equal(bench.nextIndex(), null);
  assert.equal(bench.runs[0].metadata.scenario, plan.scenario);
  bench.applyPlan({ ...plan, task: 'new-task' }, bench.revision);
  assert.equal(bench.nextIndex(), 7);
});

test('pre-flight failure prevents capture and a repeat check can recover', async () => {
  let fail = true;
  class Flaky extends MockAdapter {
    async preflight() { if (this.device.role === 'tx' && fail) throw Error('Disconnected'); }
  }
  const bench = new Workbench({ makeAdapter: d => new Flaky(d) });
  await bench.command('configure');
  await assert.rejects(bench.command('preflight'), /devices failed/);
  await assert.rejects(bench.command('start'), /unavailable/);
  assert.ok(bench.events.some(e => e.level === 'error' && e.source === 'wifi.tx'));
  fail = false;
  await bench.command('preflight');
  assert.equal(bench.phase, 'ready');
});

test('partial start stops every participant and releases the index after recovery', async () => {
  const stopped = [];
  class Flaky extends MockAdapter {
    async start(run) { await super.start(run); if (this.device.role === 'robot') throw Error('Missing ACK'); }
    async stop(run) { stopped.push(this.device.id); return super.stop(run); }
  }
  const bench = new Workbench({ makeAdapter: d => new Flaky(d) });
  await ready(bench);
  await assert.rejects(bench.command('start'), /Start failed/);
  assert.equal(stopped.length, 4);
  assert.equal(bench.runs.length, 0);
  assert.equal(bench.nextIndex(), 1);
  assert.equal(bench.phase, 'configured');
});

test('retrying a partial stop targets outstanding devices and finalizes once', async () => {
  let clock = Date.now(), fail = true;
  const stopped = [];
  class Flaky extends MockAdapter {
    async stop(run) {
      stopped.push([this.device.id, run.stopped_at]);
      if (this.device.role === 'robot' && fail) throw Error('Missing ACK');
      return super.stop(run);
    }
  }
  const bench = new Workbench({ makeAdapter: d => new Flaky(d), clock: () => new Date(clock) });
  await ready(bench); await bench.command('start');
  await assert.rejects(bench.command('stop'), /Retry stop/);
  assert.equal(bench.runs.length, 0);
  assert.equal(bench.phase, 'stop-failed');
  await assert.rejects(bench.command('start'), /unavailable/);
  fail = false; clock += 10000;
  await bench.command('stop');
  assert.equal(stopped.length, 5);
  assert.equal(stopped.at(-1)[0], 'robot');
  assert.equal(new Set(stopped.map(entry => entry[1])).size, 1);
  assert.equal(bench.runs[0].artifacts.length, 4);
  assert.equal(bench.nextIndex(), 2);
});

test('metadata-only modalities round-trip and cannot trigger an empty acquisition', async () => {
  const bench = new Workbench({ plan: { ...fixture, modal: ['mmv', 'acoustic'] } });
  assert.equal(bench.nodes.length, 0);
  await assert.rejects(bench.command('configure'), /Enable WiFi or robot/);
});
