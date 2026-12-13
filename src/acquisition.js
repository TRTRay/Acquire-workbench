import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpAgentAdapter } from './agent-adapter.js';
import { analyzeRun, stallThreshold, zeroIntervals } from './analyzer.js';
import { loadFleet, resolveDevice, saveFleet, validateFleet } from './fleet.js';
import { batchTag, deleteProfile, listProfiles, rxAliasMap, sampleKey, saveProfile, selectProfile, timing, validateProfile } from './profile.js';
import { loadScenario } from './scenario.js';
import { AtomJsonStore } from './store.js';
import { deployFleet, emergencyCleanupRemote } from './ssh-ops.js';
import { InputError } from './plan.js';
import { analyzeDatSnr, DEFAULT_MIN_ANTENNA_SNR_DB, MIN_USABLE_ANTENNAS } from './snr.js';

const configRoot = fileURLToPath(new URL('../configs/', import.meta.url));
const conflict = message => new InputError(message, 409);
const stamp = () => new Date().toISOString();
const sampleName = index => 'sample-' + String(index).padStart(3, '0');
const sameTask = (a,b) => a.experiment_batch === b.experiment_batch && a.task === b.task;
const maskDevice = ({ password, ...device }) => device;
const elapsed = (run, hz, count) => Math.min(count, Math.max(0, Math.floor((performance.now() - run.txStart) * hz / 1000)));
function emptyAntennaSnr(threshold_db = DEFAULT_MIN_ANTENNA_SNR_DB, min_usable_antennas = MIN_USABLE_ANTENNAS) {
  return {
    threshold_db,
    min_usable_antennas,
    frames_total: 0,
    frames_valid: 0,
    invalid_perm_frames: 0,
    nrx: 3,
    usable_count: 0,
    antennas: ['A', 'B', 'C'].map((label, i) => ({
      index: i + 1, label, snr_db: null, p10_db: null, mean_db: null, usable: false
    }))
  };
}

// Demo uses the same sequencing, queue and manifest path as a hardware profile.
class DemoAgent {
  constructor(device, rxIndex = 0) { this.device = device; this.rxIndex = rxIndex; }
  async setup(c) { return { verified_nic: { ...c, iface: c.role === 'tx' ? 'mon0' : 'wlan0', width: c.bandwidth,
    frequency_mhz: c.channel === 14 ? 2484 : c.channel <= 13 ? 2407 + 5*c.channel : 5000 + 5*c.channel } }; }
  async preflight() { return { ok: true }; }
  async start(r) { this.run = r; this.started = Date.now(); return { ok: true, ready: this.device.role === 'rx' }; }
  async status() {
    const alive = this.run && (this.device.role === 'rx' || Date.now() < this.started + this.run.duration_s * 1000);
    return { active_run: this.run && { run_id: this.run.id, alive: !!alive, exit_code: alive ? null : 0 } };
  }
  async logs() { return { lines: [] }; }
  async abort() { this.run = null; return { aborted: true }; }
  async stop({ elapsed_ms, min_antenna_snr_db } = {}) {
    const r = this.run; this.run = null;
    if (this.device.role === 'tx') return { exit_code: 0, simulated: true };
    const ms = Math.min(r.duration_s*1000,elapsed_ms ?? r.duration_s*1000);
    const count = Math.min(r.count,Math.round(ms*r.hz/1000));
    const buckets = Array.from({ length: Math.ceil(ms/500) }, (_,i) => ({
      t_ms: i*500, packets: Math.round(Math.min(count,(i+1)*r.hz/2)) - Math.round(Math.min(count,i*r.hz/2)), bytes: 0 }));
    const threshold_db = Number.isFinite(min_antenna_snr_db) ? min_antenna_snr_db : DEFAULT_MIN_ANTENNA_SNR_DB;
    const baseSnrs = this.rxIndex === 0 ? [9.4, 21.8, 26.3] : [19.6, 24.5, 22.1];
    const antenna_snr = count > 0 ? (() => {
      const antennas = ['A', 'B', 'C'].map((label, i) => {
        const snr_db = baseSnrs[i];
        return {
          index: i + 1,
          label,
          snr_db,
          p10_db: Math.round((snr_db - 1.2) * 100) / 100,
          mean_db: Math.round((snr_db - 0.1) * 100) / 100,
          usable: snr_db >= threshold_db
        };
      });
      return {
        threshold_db,
        min_usable_antennas: MIN_USABLE_ANTENNAS,
        frames_total: count,
        frames_valid: count,
        invalid_perm_frames: 0,
        nrx: 3,
        usable_count: antennas.filter(a => a.usable).length,
        antennas
      };
    })() : emptyAntennaSnr(threshold_db);
    return { exit_code: 0, simulated: true, sha256_ok: true, bytes_received: count * 215, packet_count: count,
      truncated_tail_bytes: 0, timeline_buckets: buckets, tx_window_ms: [0,ms], antenna_snr };
  }
}

export class Acquisition {
  constructor(bench, options) {
    this.b = bench;
    this.configDir = options.configDir;
    const dir = this.configDir ?? configRoot;
    this.scenarioDir = join(dir,'scenarios');
    this.fleet = options.fleet ? validateFleet(options.fleet) : loadFleet(join(dir,'fleet.json'));
    const profiles = options.profiles ?? (options.profile ? [options.profile] : listProfiles(join(dir,'profiles'),this.fleet));
    this.profiles = new Map(profiles.map(p => [p.profile_id,validateProfile(p,this.fleet)]));
    this.captureDir = options.captureDir && resolve(options.captureDir);
    this.store = options.store ?? new AtomJsonStore(options.storePath);
    this.deploy = options.deployFleet ?? deployFleet;
    this.makeAdapter = options.makeAgent ?? (d => new HttpAgentAdapter(d));
    this.pollMs = options.pollMs ?? 350;
    const saved = this.store.load({});
    this.attempts = new Map(saved.attempts ?? []);
    this.mode = saved.capture_mode ?? 'sequential';
    this.retakeIndex = saved.retake_index ?? null;
    this.targetIndex = null;
    this.selected = null;
    this.managed = Boolean(options.profile || options.configDir || options.profiles || saved.selected_profile || saved.profile_managed);
    this.prompt = saved.pending_prompt ?? null;
    this.orphans = [];
    this.publication = saved.publication ?? null;
    this.pendingTag = saved.pending_tag ?? null;
    if (saved.runs) bench.runs = saved.runs;
    if (saved.events) { bench.events = saved.events; bench.sequence = saved.events[0]?.id ?? 0; }
    if (this.managed) {
      const id = options.profile?.profile_id ?? (this.profiles.has(saved.selected_profile) ? saved.selected_profile :
        this.profiles.has('mock-demo') ? 'mock-demo' : this.profiles.keys().next().value);
      if (id !== undefined) {
        this.install(id);
        const index = saved.target_index;
        if (id === saved.selected_profile && Number.isInteger(index) && index >= bench.plan.index_range[0] && index <= bench.plan.index_range[1]) {
          this.targetIndex = index;
          this.retakeIndex = this.queue().includes(index) ? index : null;
        }
      } else this.clearSelection();
    }
    if (this.publication) this.publish();
    if (this.pendingTag) this.commitTag();
  }

  save() {
    this.store.save({ schema_version: 1, profile_managed: this.managed, selected_profile: this.selected, attempts: [...this.attempts],
      capture_mode: this.mode, target_index:this.targetIndex, retake_index:this.retakeIndex, retake_queue: this.queue(), pending_prompt: this.prompt,
      events: this.b.events, runs: this.b.runs, publication: this.publication, pending_tag: this.pendingTag });
  }
  editable() { this.b.expect('idle','synced','configured','ready'); }
  requireSelection() { if (!this.selected) throw conflict('当前无可用采集方案，请先新建或导入方案'); }
  clearSelection() {
    this.selected = null;
    const b = this.b;
    b.plan = null; b.mode = 'mock'; b.phase = 'idle'; b.nodes = []; b.revision++;
    this.prompt = null; this.retakeIndex = null; this.targetIndex = null;
  }
  install(id) {
    const p = selectProfile(this.profiles,id);
    this.managed = true;
    this.selected = id;
    this.retakeIndex = null; this.targetIndex = null;
    const b = this.b;
    b.plan = p; b.mode = p.mode; b.phase = 'idle'; b.revision++;
    if (this.prompt && (!this.prompt.nodes.every(id=>p.wifi.rx_nodes.includes(id)) ||
        this.latest().get(this.prompt.sample_index)?.id !== this.prompt.run_id)) this.prompt = null;
    b.nodes = [p.wifi.tx_node,...p.wifi.rx_nodes].map((id,i) => {
      const d = resolveDevice(this.fleet.devices.find(d => d.id === id),this.fleet.defaults);
      const device = { ...d, role: i === 0 ? 'tx' : 'rx', node: id };
      return { device, adapter: p.mode === 'mock' ? new DemoAgent(device, i - 1) : this.makeAdapter(device),
        status: 'unknown', online: null, detail: '' };
    });
  }
  select(id) {
    this.editable();
    this.install(id);
    this.retakeIndex = null;
    this.b.log('control','Selected profile ' + id);
    this.save();
  }
  putFleet(value) {
    this.editable();
    const fleet = validateFleet(value);
    for (const p of this.profiles.values()) validateProfile(p,fleet);
    if (this.configDir) saveFleet(join(this.configDir,'fleet.json'),fleet);
    this.fleet = fleet;
    if (this.selected) this.install(this.selected);
    this.save();
  }
  putProfile(value, id) {
    this.editable();
    const p = validateProfile(value,this.fleet);
    if (id && (!this.profiles.has(id) || id !== p.profile_id)) throw new InputError('Profile ID mismatch or missing',404);
    if (!id && [...this.profiles.keys()].some(key => key.toLowerCase() === p.profile_id.toLowerCase())) throw conflict('Profile already exists');
    if (this.configDir) saveProfile(join(this.configDir,'profiles'),p,this.fleet);
    this.profiles.set(p.profile_id,p);
    if (this.selected === null || p.profile_id === this.selected) this.install(p.profile_id);
    else this.b.revision++;
    this.save();
  }
  removeProfile(id) {
    this.editable();
    if (!this.profiles.has(id)) throw new InputError('Profile not found',404);
    if (this.configDir) deleteProfile(join(this.configDir,'profiles'),id);
    this.profiles.delete(id);
    if (id === this.selected) {
      if (this.profiles.size) this.install(this.profiles.keys().next().value);
      else this.clearSelection();
    } else this.b.revision++;
    this.save();
  }
  latest() {
    const samples = new Map();
    if (!this.selected) return samples;
    for (const r of this.b.runs) if (sameTask(this.b.plan,r.metadata) && !samples.has(r.sample_index)) samples.set(r.sample_index,r);
    return samples;
  }
  queue() { return [...this.latest().values()].filter(r => r.verdict === 'invalid').map(r => r.sample_index).sort((a,b)=>a-b); }
  setMode(mode, index = undefined) {
    this.requireSelection();
    this.editable();
    if (mode !== undefined && !['sequential','retake'].includes(mode)) throw new InputError('Unknown capture mode');
    const [first,last] = this.b.plan.index_range;
    if (index != null && (!Number.isInteger(index) || index < first || index > last)) throw new InputError('样本编号超出方案范围');
    if (mode !== undefined) this.mode = mode;
    this.targetIndex = index ?? null;
    this.retakeIndex = this.queue().includes(this.targetIndex) ? this.targetIndex : null;
    this.save();
  }
  next() {
    if (!this.selected) return null;
    const [first,last] = this.b.plan.index_range;
    if (this.targetIndex !== null && this.targetIndex >= first && this.targetIndex <= last) return this.targetIndex;
    if (this.mode === 'retake') return this.queue()[0] ?? null;
    return this.nextSequential();
  }
  nextSequential() {
    if (!this.selected) return null;
    const [first,last] = this.b.plan.index_range, used = this.latest();
    let i = first; while (used.has(i)) i++;
    return i <= last ? i : null;
  }
  config(node) {
    const { channel, bandwidth, tx_rate_hex } = this.b.plan.wifi;
    return { role: node.device.role, channel, bandwidth, tx_rate_hex };
  }
  async prepare(action) {
    this.requireSelection();
    const b = this.b, deploy = action === 'deploy', setup = ['setup','configure'].includes(action);
    if (deploy || setup) this.editable();
    else b.expect('configured','ready');
    if (this.orphans.length) throw conflict('Clear residual captures before preparing devices');
    b.phase = deploy ? 'deploying' : setup ? 'configuring' : 'checking';
    try {
      let deployed;
      if (deploy && b.mode === 'real') {
        await this.detectOrphans();
        if (this.orphans.length) throw conflict('Clear residual captures before deployment');
      }
      if (deploy && b.mode === 'real') deployed = await this.deploy(b.nodes.map(n => n.device),this.fleet.defaults);
      const ok = await b.fanout(b.nodes,action,deploy ? 'synced' : setup ? 'configured' : 'ready',async n => {
        if (deploy) {
          const result = deployed?.find(d => d.device_id === n.device.id);
          if (deployed && !result?.ok) throw Error(result?.error ?? 'No deployment acknowledgement');
          n.health = result; n.online = true;
          if (result?.paths?.rx) n.device.paths.log_to_file_sync = result.paths.rx;
        } else {
          const config = this.config(n);
          const result = setup ? await n.adapter.setup(config) : await n.adapter.preflight({ role: config.role, expected_nic: config });
          n.nic = result.verified_nic ?? n.nic; n.online = true;
        }
      });
      if (!ok) throw conflict('One or more nodes failed ' + action + '. See the device event log.');
      b.phase = deploy ? 'synced' : setup ? 'configured' : 'ready';
    } catch (e) { b.phase = deploy ? 'idle' : setup ? 'synced' : 'configured'; throw e; }
    finally { this.save(); }
  }

  async start() {
    this.requireSelection();
    const b = this.b;
    b.expect('ready');
    if (this.orphans.length) throw conflict('Clear orphaned captures first');
    const index = this.next();
    if (index === null) throw conflict('No sample index available');
    if (!this.captureDir && b.mode === 'real') throw conflict('Set a capture directory before starting hardware');
    const p = b.plan, w = p.wifi, id = randomUUID();
    const key = JSON.stringify([p.experiment_batch,p.task,index]);
    const attempt = (this.attempts.get(key) ?? this.latest().get(index)?.attempt ?? 0) + 1;
    const directory = this.captureDir && join(this.captureDir,p.experiment_batch,p.task,sampleName(index));
    if (directory && !this.latest().has(index) && existsSync(directory) &&
        readdirSync(directory,{ withFileTypes:true }).some(f=>f.isFile())) {
      throw conflict('Sample directory already contains unregistered data');
    }
    const stage = directory && join(dirname(directory),'.run-' + id);
    if (stage) mkdirSync(stage,{ recursive: true });
    const run = { id, sample_index: index, attempt, directory, stage, metadata: structuredClone(p),
      batch: p.experiment_batch, task: p.task, started_at: stamp(), duration_s: w.duration_s,
      hz: w.sample_rate_hz, ...timing(w.sample_rate_hz,w.duration_s), length: w.packet_length, mode: w.inject_mode,
      artifacts: new Map(), participants: new Set(), aborted: false, cancel: new AbortController() };
    this.attempts.set(key,attempt); this.save();
    b.active = run; b.phase = 'arming_rx';
    this.prompt = null;
    run.arm = this.arm(run);
    try { await run.arm; }
    catch (e) {
      if (!run.userAbort) b.log('control',e.message,'error');
      await this.finish(run);
      if (!run.userAbort) throw conflict('RX/TX start failed: ' + e.message);
    }
  }
  async arm(run) {
    const b = this.b, [tx,...rx] = b.nodes, w = b.plan.wifi;
    const results = await Promise.allSettled(rx.map(async n => {
      run.participants.add(n.device.id);
      try {
        await n.adapter.start({ ...run, node_id: n.device.id, directory: run.stage, signal: run.cancel.signal });
        n.status = 'armed';
      } catch (error) {
        run.cancel.abort(error);
        throw error;
      }
    }));
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw run.cancel.signal.reason ?? failed.reason;
    await delay(w.pre_roll_ms,undefined,{ signal: run.cancel.signal });
    run.participants.add(tx.device.id);
    run.txStart = performance.now();
    run.txWallStart = Date.now();
    await tx.adapter.start(run);
    run.txAccepted = true;
    run.cancel.signal.throwIfAborted();
    b.phase = 'recording';
    for (const n of b.nodes) n.status = 'recording';
    b.log('control','All RX streams ready. TX started for sample ' + run.sample_index,'success');
    this.monitor(run).catch(e => b.log('control',e.message,'error'));
  }
  async monitor(run) {
    const b = this.b, tx = b.nodes[0];
    const limit = run.txStart + run.duration_s * 1000 + 30000;
    while (b.active === run && !run.cancel.signal.aborted && b.phase === 'recording') {
      try {
        const status = await tx.adapter.status();
        if (run.cancel.signal.aborted) return;
        tx.online = true;
        tx.nic = status.nic ?? tx.nic;
        const proc = status.active_run;
        if (proc?.run_id === run.id && !proc.alive && Number.isInteger(proc.exit_code)) {
          const elapsedMs = proc.stopped_at - proc.started_at;
          run.txEnd = elapsedMs > 0 ? Math.min(performance.now(),run.txStart + elapsedMs) : performance.now();
          run.txExit = proc.exit_code;
          await delay(b.plan.wifi.post_roll_ms,undefined,{ signal: run.cancel.signal });
          await this.finish(run);
          return;
        }
      } catch (e) {
        if (run.cancel.signal.aborted || b.phase !== 'recording') return;
        tx.online = false; tx.detail = e.message;
      }
      if (performance.now() > limit) {
        b.log('control','TX completion timed out','error');
        await this.finish(run);
        return;
      }
      for (const node of b.nodes.slice(1)) {
        const live = this.live(node);
        if (live.stalled && !node.stalled) b.log(node.device.id,'No new frames during TX','warning');
        node.stalled = live.stalled;
      }
      await delay(this.pollMs,undefined,{ signal: run.cancel.signal }).catch(()=>{});
    }
  }
  live(node) {
    const run = this.b.active;
    if (!run) return {};
    if (node.device.role === 'tx') return { expected: run.count, packet_count: elapsed(run,run.hz,run.count) || 0 };
    const sink = node.adapter.runs?.get(run.id)?.sink, stats = sink?.stats();
    if (!stats) {
      const mock = this.b.mode === 'mock', count = mock ? elapsed(run,run.hz,run.count) || 0 : 0;
      const end = Math.ceil(2*count/run.hz), start = Math.max(0,end-40);
      const timeline_buckets = Array.from({length:end-start},(_,i) => {
        const b = start+i;
        return { t_ms:b*500, packets:Math.min(count,Math.round((b+1)*run.hz/2))-Math.round(b*run.hz/2) };
      });
      return { expected:run.count, packet_count:count, timeline_buckets, instantaneous_hz:mock && this.b.phase==='recording' ? run.hz : 0 };
    }
    const window = [run.txStart - sink.started, (run.txEnd ?? performance.now()) - sink.started];
    const stalled = run.txAccepted && zeroIntervals(stats.timeline_buckets,...window).trailing >=
      1000 * stallThreshold(this.b.plan.analysis.stall_zero_seconds,run.hz);
    return { ...stats, timeline_buckets: stats.timeline_buckets.slice(-40), stalled, expected: run.count };
  }
  async abort() {
    const b = this.b;
    b.expect('arming_rx','recording','stop-failed');
    const run = b.active;
    run.userAbort = true; run.aborted = true; run.cancel.abort();
    if (b.phase === 'arming_rx') {
      // Wake READY/open-stream waits, then confirm every possibly accepted start.
      await Promise.allSettled(b.nodes.filter(n => run.participants.has(n.device.id)).map(n => n.adapter.abort(run)));
      await run.arm.catch(()=>{});
    }
    await this.finish(run);
  }
  finish(run, ssh = false) {
    if (this.b.active !== run) return;
    if (!run.finishing) run.finishing = this.collect(run,ssh).finally(() => { run.finishing = null; });
    return run.finishing;
  }
  async collect(run, ssh) {
    const b = this.b;
    b.phase = 'finishing'; run.txEnd ??= performance.now();
    run.stopped_at ??= stamp();
    const pending = b.nodes.filter(n => run.participants.has(n.device.id) && !run.artifacts.has(n.device.id));
    const ok = await b.fanout(pending,'Finish','ready',async node => {
      const id = node.device.id;
      const sink = node.adapter.runs?.get(run.id)?.sink;
      let a;
      try {
        if (!run.txAccepted || (run.userAbort && node.device.role === 'tx')) {
          try { a = await node.adapter.abort(run); }
          catch (e) { if (!/Unknown run/i.test(e.message)) throw e; a = { aborted: true }; }
        } else {
          a = await node.adapter.stop({ id: run.id, analyzeIntegrity: true,
            min_antenna_snr_db: b.plan.analysis.min_antenna_snr_db,
            ...(b.mode === 'mock' && run.userAbort && {elapsed_ms:Math.max(0,run.txEnd-run.txStart)}) });
        }
      } catch (e) {
        if (!ssh || b.mode !== 'real') throw e;
        await emergencyCleanupRemote(node.device,{ defaults: this.fleet.defaults });
        sink?.cancel(); await sink?.done.catch(()=>{});
        a = { ...sink?.stats(), sha256_ok: false, packet_count: sink?.frames.packet_count ?? 0,
          bytes_received: sink?.bytes ?? 0, exit_code: null, error: e.message };
      }
      if (node.device.role === 'rx' && sink) a.tx_window_ms = [run.txStart - sink.started,run.txEnd - sink.started];
      run.artifacts.set(id,{ ...a, node_id: id, device_id: id, role: node.device.role });
    });
    if (!ok) { b.phase = 'stop-failed'; this.save(); throw conflict('Retry stop for the unconfirmed devices'); }
    if (!run.txAccepted) {
      // A failed arm consumes its remote filename, but releases the sample index.
      if (run.stage) rmSync(run.stage,{recursive:true,force:true});
      b.active = null; b.phase = 'configured';
      b.log('control','Arming cancelled. Sample index released.','warning'); this.save(); return;
    }
    let manifest;
    try {
      const artifacts = b.nodes.map(n => run.artifacts.get(n.device.id));
      const [tx,...rx] = artifacts;
      tx.started_at = new Date(run.txWallStart).toISOString();
      tx.stopped_at = new Date(run.txWallStart + run.txEnd - run.txStart).toISOString();
      const threshold_db = b.plan.analysis.min_antenna_snr_db ?? DEFAULT_MIN_ANTENNA_SNR_DB;
      await Promise.all(rx.map(async a => {
        if (a.antenna_snr || !a.path) return;
        try {
          a.antenna_snr = await analyzeDatSnr(a.path, { threshold_db });
        } catch {
          a.antenna_snr = emptyAntennaSnr(threshold_db);
        }
      }));
      const auto_report = analyzeRun({ expected_count: run.count, sample_rate_hz: run.hz, duration_s: run.duration_s,
        aborted: run.userAbort, analysis_config: b.plan.analysis, tx_result: { ...tx, exit_code: run.txExit ?? (run.userAbort ? tx.exit_code : null) }, rx_results: rx });
      for (const a of rx) if (a.path) a.path = join(run.directory,basename(a.path));
      manifest = { id: run.id, sample_index: run.sample_index, sample_key: sampleKey(run.batch,run.sample_index),
        rx_aliases: rxAliasMap(run.metadata), attempt: run.attempt, mode: b.mode, metadata: run.metadata,
        started_at: run.started_at, stopped_at: run.stopped_at, directory: run.directory, expected_count: run.count,
        delay_us: run.delay_us, artifacts, verdict: auto_report.verdict, auto_report, manual_override: null };
      if (!this.publication) {
        const old = this.latest().get(run.sample_index);
        let oldFiles = [];
        if (run.stage) {
          new AtomJsonStore(join(run.stage,'tx.meta.json')).save(tx);
          new AtomJsonStore(join(run.stage,'manifest.json')).save(manifest);
          if (existsSync(run.directory)) oldFiles = readdirSync(run.directory,{withFileTypes:true}).filter(f => f.isFile()).map(f=>f.name);
          if (oldFiles.length && !old) throw conflict('Sample directory already contains unregistered data');
        }
        this.publication = { manifest, stage: run.stage, oldId: old?.id, oldFiles,
          archive: old && run.directory && join(run.directory,'_attempts','attempt-' + String(old.attempt).padStart(2,'0') + '-' + old.verdict) };
        this.save();
      }
      this.publish();
    } catch (e) { b.phase = 'stop-failed'; throw e; }
    for (const n of b.nodes) { n.adapter.runs?.delete(run.id); n.stalled = false; }
    b.active = null; b.phase = run.userAbort ? 'configured' : 'ready';
  }
  publish() {
    const { manifest: m, stage, oldId, oldFiles, archive } = this.publication, b = this.b;
    const previous = b.runs.find(r=>r.id===oldId);
    if (stage) {
      mkdirSync(m.directory,{recursive:true});
      if (archive) {
        mkdirSync(archive,{recursive:true});
        for (const file of oldFiles) {
          const to = join(archive,file);
          if (!existsSync(to)) renameSync(join(m.directory,file),to);
        }
        if (previous) {
          previous.directory = archive;
          for (const a of previous.artifacts) if (a.path) a.path = join(archive,basename(a.path));
          new AtomJsonStore(join(archive,'manifest.json')).save(previous);
        }
      }
      if (existsSync(stage)) {
        for (const f of readdirSync(stage)) renameSync(join(stage,f),join(m.directory,f));
        rmSync(stage,{recursive:true});
      }
    }
    if (!b.runs.some(r=>r.id === m.id)) b.runs.unshift(m);
    this.targetIndex = null; this.retakeIndex = null;
    const ids = m.auto_report.reset_recommended_nodes;
    this.prompt = ids.length ? { run_id: m.id, sample_index: m.sample_index, nodes: ids, reasons: m.auto_report.reasons } : null;
    b.log('analysis','Sample ' + m.sample_index + ' · ' + m.verdict + ' · ' + m.auto_report.summary,m.verdict === 'valid' ? 'success' : 'warning');
    const pending = this.publication; this.publication = null;
    try { this.save(); } catch (e) { this.publication = pending; throw e; }
  }
  tag(id, tag) {
    this.editable();
    const m = this.b.runs.find(r=>r.id===id);
    if (!m) throw new InputError('Run not found',404);
    if (!['valid','invalid'].includes(tag?.verdict) || (tag.note !== undefined && typeof tag.note !== 'string')) throw new InputError('Invalid verdict or note');
    this.pendingTag = { id, verdict: tag.verdict, note: tag.note ?? '', at: stamp() };
    this.save();
    this.commitTag();
    return m;
  }
  commitTag() {
    const { id, ...override } = this.pendingTag;
    const m = this.b.runs.find(r=>r.id===id);
    const next = { ...m, verdict: override.verdict, manual_override: override };
    if (m.directory && m.auto_report) new AtomJsonStore(join(m.directory,'manifest.json')).save(next);
    Object.assign(m,next);
    const pending = this.pendingTag;
    this.pendingTag = null;
    try { this.save(); } catch (e) { this.pendingTag = pending; throw e; }
  }
  node(id) {
    const n = this.b.nodes.find(n=>n.device.id===id);
    if (!n) throw new InputError('Unknown participant',404);
    return n;
  }
  async reset(ids) {
    this.requireSelection();
    this.editable();
    const nodes = ids.map(id=>this.node(id));
    if (!nodes.length) return;
    this.b.phase = 'resetting';
    const ok = await this.b.fanout(nodes,'Reset NIC','configured',async n => {
      const result = await n.adapter.setup(this.config(n));
      n.nic = result.verified_nic; n.online = true; n.stalled = false;
    });
    this.b.phase = 'configured';
    if (this.prompt) {
      this.prompt.nodes = this.prompt.nodes.filter(id=>!nodes.some(n=>n.device.id===id && n.status==='configured'));
      if (!this.prompt.nodes.length) this.prompt = null;
    }
    this.save();
    if (!ok) throw conflict('NIC reset failed. See node logs.');
  }
  dismiss() { this.prompt = null; this.save(); }
  heartbeat() {
    if (this.b.mode !== 'real' || this.refreshing || Date.now() < (this.nextHeartbeat ?? 0)) return;
    this.nextHeartbeat = Date.now() + 1000;
    this.refreshing = Promise.all(this.b.nodes.map(async n => {
      if (!n.adapter.request || (this.b.phase === 'recording' && n.device.role === 'tx')) return;
      try {
        const status = await n.adapter.request('/status',undefined,1800);
        n.online = true; n.nic = status.nic ?? n.nic;
        if (status.last_error) n.detail = status.last_error;
      } catch { n.online = false; }
    })).finally(()=>{ this.refreshing = null; });
  }
  async detectOrphans() {
    if (this.probe) return this.probe;
    this.probe = this.probeFleet().finally(()=>{this.probe=null;});
    return this.probe;
  }
  async probeFleet() {
    const fleet = this.fleet;
    const found = await Promise.all(fleet.devices.map(async d => {
      const device = resolveDevice(d,fleet.defaults);
      const adapter = this.makeAdapter(device);
      try {
        const s = adapter.request ? await adapter.request('/status',undefined,2200) : await adapter.status();
        if (s.active_run || s.startup_orphan_pids?.length) return { device_id:d.id, run_id:s.active_run?.run_id, pids:s.startup_orphan_pids ?? [] };
      } catch { return this.orphans.find(o=>o.device_id===d.id); }
    }));
    if (fleet === this.fleet) this.orphans = found.filter(Boolean);
    return this.orphans;
  }
  async clearOrphans() {
    this.editable();
    const prior = this.b.phase; this.b.phase='clearing';
    try {
      await this.probe;
      if (!this.orphans.length) return;
      const before = [...this.orphans];
      const outcomes = await Promise.allSettled(before.map(async o => {
        const device = resolveDevice(this.fleet.devices.find(d=>d.id===o.device_id),this.fleet.defaults);
        if (o.run_id) await this.makeAdapter(device).abort(o.run_id);
        if (o.pids.length) await emergencyCleanupRemote(device,{defaults:this.fleet.defaults});
      }));
      await this.detectOrphans();
      outcomes.forEach((outcome,i) => {
        if (outcome.status === 'rejected' && !this.orphans.some(o=>o.device_id === before[i].device_id)) this.orphans.push(before[i]);
      });
      if (this.orphans.length) throw conflict('Some orphaned captures remain unconfirmed');
    } finally { this.b.phase=prior; }
  }
  snapshot() {
    const b = this.b;
    const history = b.runs.map(r => {
      const batch = r.metadata.experiment_batch, expected = r.expected_count ?? null;
      const names = r.rx_aliases ?? (r.metadata.wifi?.rx_nodes ? rxAliasMap(r.metadata) : {});
      return { id:r.id, mode:r.mode, sample_index:r.sample_index, sample_key:r.sample_key ?? sampleKey(batch,r.sample_index),
        started_at:r.started_at, stopped_at:r.stopped_at, batch, task:r.metadata.task, files:r.artifacts.length, attempt:r.attempt,
        verdict:r.verdict, auto_verdict:r.auto_report?.verdict ?? r.verdict, manual_overridden:Boolean(r.manual_override),
        rx_yields:r.artifacts.filter(a => a.role === 'rx').map((a,i) => {
          const id = a.node_id ?? a.device_id;
          return {node_id:id, rx_alias:names[id] ?? 'rx'+(i+1), packet_count:a.packet_count ?? null,
            expected_count:expected, yield_ratio:expected && Number.isFinite(a.packet_count) ? a.packet_count/expected : null,
            antenna_snr:a.antenna_snr ?? null};
        }), note:r.manual_override?.note, summary:r.auto_report?.summary, reasons:r.auto_report?.reasons };
    });
    if (this.selected === null) return {
      profile_managed:true, mode:b.mode, revision:b.revision, phase:'idle', plan:null, selected_profile:null,
      batch_tag:null, sample_key_preview:null,
      batch_progress:{total:0, completed:0, valid:0, invalid:0, remaining:0}, batch_samples:[],
      scenario_data:null, profiles:[], capture_mode:this.mode, target_index:null, retake_queue:[],
      pending_prompt:null, orphans:this.orphans, next_index:null, next_sequential_index:null,
      next_is_retake:false, latest_sample_index:null, devices:[], active:null, history, events:b.events
    };
    this.heartbeat();
    const p = b.plan, w = p.wifi, aliases = rxAliasMap(p), next = this.next(), [first,last] = p.index_range;
    const latestMap = this.latest();
    const samples = [...latestMap.values()].filter(r => r.sample_index >= first && r.sample_index <= last).sort((a,b)=>a.sample_index-b.sample_index);
    const valid = samples.filter(r => r.verdict === 'valid').length, total = last-first+1;
    const items = new Map(history.map(item => [item.id,item])), attempts = new Map();
    for (const r of b.runs) if (sameTask(p,r.metadata)) attempts.set(r.sample_index,(attempts.get(r.sample_index) ?? 0)+1);
    const batch_samples = samples.map(r => {
      const item = items.get(r.id);
      return {id:r.id, sample_index:r.sample_index, sample_key:item.sample_key, attempt:r.attempt ?? 1,
        total_attempts:attempts.get(r.sample_index), verdict:r.verdict, auto_verdict:r.auto_report?.verdict ?? r.verdict,
        manual_overridden:Boolean(r.manual_override), in_retake_queue:r.verdict === 'invalid', note:r.manual_override?.note ?? '',
        summary:r.auto_report?.summary ?? '', reasons:r.auto_report?.reasons ?? [], rx_yields:item.rx_yields,
        started_at:r.started_at, stopped_at:r.stopped_at};
    });
    const recent = history.find(r => r.batch === p.experiment_batch && r.task === p.task);
    const recentRun = recent && b.runs.find(r => r.id === recent.id);
    return { profile_managed:true, mode: b.mode, revision: b.revision, phase: b.phase, plan: b.plan, selected_profile: this.selected,
      batch_samples, target_index:this.targetIndex, next_is_retake:next !== null && latestMap.has(next), latest_sample_index:recent?.sample_index ?? null,
      batch_tag:batchTag(p.experiment_batch), sample_key_preview:sampleKey(p.experiment_batch,b.active?.sample_index ?? next),
      batch_progress:{total, completed:samples.length, valid, invalid:samples.filter(r=>r.verdict==='invalid').length, remaining:total-samples.length},
      scenario_data:loadScenario(this.scenarioDir,p.scenario),
      profiles: [...this.profiles.keys()], capture_mode: this.mode, retake_queue: this.queue(),
      pending_prompt: this.prompt, orphans: this.orphans, next_index: next, next_sequential_index: this.nextSequential(),
      devices: b.nodes.map(n => {
        const tx = n.device.role === 'tx', alias = tx ? 'tx' : aliases[n.device.id];
        const artifact = tx && recentRun?.artifacts.find(a => a.role === 'tx' && (a.node_id ?? a.device_id) === n.device.id);
        const result = artifact ? {packet_count:artifact.packet_count ?? null, expected_count:recentRun.expected_count ?? null,
          yield_ratio:recentRun.expected_count && Number.isFinite(artifact.packet_count) ? artifact.packet_count/recentRun.expected_count : null}
          : recent?.rx_yields.find(r => r.node_id === n.device.id);
        return { ...maskDevice(n.device), online:n.online, status:n.status, detail:n.detail, rx_alias:alias,
          position:(tx ? w.tx_position : w.rx_positions?.[alias]) ?? n.device.position,
          last_sample:result ? { sample_index:recent.sample_index, sample_key:recent.sample_key, packet_count:result.packet_count,
            expected_count:result.expected_count, yield_ratio:result.yield_ratio, verdict:recent.verdict,
            ...(tx ? {} : { antenna_snr: result.antenna_snr ?? null }) } : null,
          nic:n.nic, agent_version:n.health?.agent_version, live:this.live(n) };
      }),
      active: b.active ? { id:b.active.id, sample_index:b.active.sample_index, attempt:b.active.attempt, started_at:b.active.started_at } : null,
      history, events:b.events };
  }
}
