import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DeviceAdapter } from './adapters.js';
import { resolveCredentials } from './ssh-ops.js';
import { LiveStreamSink } from './stream-sink.js';

const idOf = run => typeof run === 'string' ? run : run.run_id ?? run.id;
const endpoint = (id, action) => '/runs/' + encodeURIComponent(id) + '/' + action;

function deadline(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  })]).finally(() => clearTimeout(timer));
}

export class HttpAgentAdapter extends DeviceAdapter {
  constructor(device, options = {}) {
    super();
    this.device = device;
    this.baseUrl = options.baseUrl ?? ('http://' + device.ip + ':' + (device.agent_port ?? 8765));
    this.timeout = options.timeoutMs ?? 30000;
    this.streamOptions = options.streamOptions;
    this.runs = new Map();
  }

  async request(path, body, timeout = this.timeout) {
    const options = { signal: AbortSignal.timeout(timeout), redirect: 'error' };
    if (body !== undefined) Object.assign(options, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const response = await fetch(new URL(path, this.baseUrl), options);
    const result = await response.json();
    if (!response.ok || result.ok === false) {
      const error = new Error(result.error ?? ('Agent ' + path + ' failed with exit ' + result.exit_code));
      error.result = result;
      throw error;
    }
    return result;
  }

  async timed(path, body) {
    const sent = Date.now(), start = performance.now();
    const result = await this.request(path, body);
    return { ...result, local_sent_ms: sent, local_received_ms: Date.now(),
      remote_utc_ms: result.utc_ms, rtt_ms: performance.now() - start };
  }

  health() { return this.timed('/health'); }
  status() { return this.request('/status'); }
  logs(lines = 200) { return this.request('/logs?lines=' + encodeURIComponent(lines)); }
  fetchSidecars(run) { return this.request(endpoint(idOf(run), 'sidecars')); }
  cleanup(run) { return this.request(endpoint(idOf(run), 'cleanup'), {}); }

  async configure(device, plan) {
    const wifi = plan.wifi;
    const bandwidth = wifi.bandwidth === 20000000 || wifi.bandwidth === 20 ? 'HT20' : wifi.bandwidth;
    const result = await this.setup({ role: device.role, channel: wifi.channel ?? 64,
      bandwidth: bandwidth ?? 'HT20', tx_rate_hex: wifi.tx_rate_hex ?? '0x4101' });
    this.device = device;
    this.plan = plan;
    return result;
  }

  async setup(config) {
    const result = await this.request('/setup', config, Math.max(this.timeout, 120000));
    this.config = { ...config };
    return result;
  }

  resetNic(config = this.config) { return this.setup(config); }

  preflight(body = { role: this.config?.role ?? this.device.role, paths: this.device.paths, expected_nic: this.config }) {
    if (body.paths) {
      const paths = Object.fromEntries(Object.entries(body.paths).map(([key, path]) =>
        [key, path.includes('{username}') ? path.replaceAll('{username}', resolveCredentials(this.device).username) : path]));
      body = { ...body, paths };
    }
    return this.timed('/preflight', body);
  }

  openStreamSink(run, localPath) {
    const id = idOf(run);
    const state = this.runs.get(id);
    if (!state) throw new Error('Start this run before opening its stream');
    if (state.sink && state.sink.localPath !== localPath) throw new Error('Stream already has a destination');
    state.sink ??= new LiveStreamSink({ ...this.streamOptions, baseUrl: this.baseUrl,
      runId: id, localPath }).start();
    return state.sink;
  }

  async start(run) {
    run.signal?.throwIfAborted();
    const id = idOf(run), role = run.role ?? this.config?.role ?? this.device.role;
    if (this.runs.has(id)) throw new Error('Run already started');
    const wifi = this.plan?.wifi ?? {};
    const node = run.node_id ?? this.device.node ?? this.device.id;
    const localPath = role === 'rx' && (run.localPath ?? (run.directory && join(run.directory, node + '.dat')));
    const args = role === 'rx' ? { batch: run.batch ?? this.plan?.experiment_batch,
      task: run.task ?? this.plan?.task, sample_index: run.sample_index, attempt: run.attempt ?? 1, node_id: node }
      : { count: run.count ?? Math.round(wifi.sample_rate_hz * wifi.duration_s),
        delay_us: run.delay_us ?? Math.round(1e6 / wifi.sample_rate_hz),
        length: run.length ?? wifi.packet_length ?? 100, mode: run.mode ?? wifi.inject_mode ?? 1 };
    const result = await this.request('/start', { run_id: id, role, ...args });
    this.runs.set(id, { role });
    if (role === 'rx') {
      try {
        if (!result.ready) throw new Error('RX agent did not confirm READY');
        run.signal?.throwIfAborted();
        if (localPath) {
          const sink = this.openStreamSink(id, localPath);
          const cancel = () => sink.cancel();
          run.signal?.addEventListener('abort', cancel, { once: true });
          try { await deadline(sink.ready, this.timeout, 'Stream open timed out'); }
          finally { run.signal?.removeEventListener('abort', cancel); }
        }
      } catch (error) {
        await this.abort(id);
        throw error;
      }
    }
    return result;
  }

  async stop(run) {
    const id = idOf(run), state = this.runs.get(id);
    if (state?.artifact) return state.artifact;
    const result = await this.request('/stop', { run_id: id }).catch(error => {
      if (state?.role === 'tx' && Number.isInteger(error.result?.exit_code)) return error.result;
      throw error;
    });
    let artifact = { ...result, device_id: this.device.id, simulated: false };
    if (result.dat_path) {
      if (!state?.sink) throw new Error('RX stop requires a local stream destination');
      const stats = await deadline(state.sink.done, this.timeout, 'Timed out draining DAT stream');
      const stopHash = stats.dat_sha256 === result.dat_sha256 && stats.bytes_received === result.dat_size;
      if (!stopHash && !run.analyzeIntegrity) {
        throw new Error('DAT SHA-256 or size mismatch on stop');
      }
      if (!result.sidecars_ready) throw new Error('Remote sidecars are missing');
      const sides = await this.fetchSidecars(id);
      const sideHash = sides.dat_sha256 === stats.dat_sha256 && sides.dat_size === stats.bytes_received;
      if (!sideHash && !run.analyzeIntegrity) {
        throw new Error('DAT SHA-256 or size mismatch in sidecars');
      }
      const path = state.sink.localPath;
      if (typeof sides.timestamps_csv !== 'string' || sides.meta_json == null) throw new Error('Incomplete sidecars');
      const meta = typeof sides.meta_json === 'string' ? sides.meta_json : JSON.stringify(sides.meta_json);
      JSON.parse(meta); // Preserve the original text, including nanosecond integers.
      await writeFile(path + '.timestamps.csv', sides.timestamps_csv, 'utf8');
      await writeFile(path + '.meta.json', meta, 'utf8');
      artifact = { ...artifact, ...stats, path, remote_sha256: result.dat_sha256, sha256_ok: stopHash && sideHash };
    }
    await this.cleanup(id);
    if (state) state.artifact = artifact;
    return artifact;
  }

  async abort(run) {
    const id = idOf(run), state = this.runs.get(id);
    try { return await this.request('/abort', { run_id: id }); }
    finally {
      state?.sink?.cancel();
      await state?.sink?.done.catch(() => {});
    }
  }
}
