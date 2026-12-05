import { createHash } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { get } from 'node:http';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export class FrameCounter {
  constructor() {
    this.packet_count = 0;
    this.truncated_tail_bytes = 0;
    this.remaining = 0;
    this.lengthHigh = 0;
  }

  push(bytes) {
    let index = 0;
    while (index < bytes.length) {
      if (this.truncated_tail_bytes === 0) {
        this.lengthHigh = bytes[index++];
        this.truncated_tail_bytes = 1;
      } else if (this.truncated_tail_bytes === 1) {
        this.remaining = this.lengthHigh * 256 + bytes[index++];
        this.truncated_tail_bytes++;
      } else {
        const used = Math.min(this.remaining, bytes.length - index);
        index += used;
        this.remaining -= used;
        this.truncated_tail_bytes += used;
      }
      if (this.truncated_tail_bytes >= 2 && this.remaining === 0) {
        this.packet_count++;
        this.truncated_tail_bytes = 0;
      }
    }
  }
}

function responseFor(url, signal, timeout) {
  return new Promise((resolve, reject) => {
    const req = get(url, { signal }, response => {
      clearTimeout(headersTimer);
      resolve(response);
    });
    const headersTimer = setTimeout(() => req.destroy(new Error('Stream connection timed out')), timeout);
    req.setTimeout(timeout, () => req.destroy(new Error('Stream idle timeout')));
    req.on('error', error => { clearTimeout(headersTimer); reject(error); });
  });
}

export class LiveStreamSink {
  constructor({ baseUrl, runId, localPath, retryMs = 150, idleTimeoutMs = 10000, clock = () => performance.now() }) {
    this.url = new URL('/runs/' + encodeURIComponent(runId) + '/stream', baseUrl);
    this.localPath = localPath;
    this.retryMs = retryMs;
    this.idleTimeoutMs = idleTimeoutMs;
    this.clock = clock;
    this.controller = new AbortController();
    this.frames = new FrameCounter();
    this.hash = createHash('sha256');
    this.buckets = [];
    this.bytes = 0;
    this.reconnects = 0;
    this.started = clock();
  }

  start() {
    if (!this.done) {
      this.started = this.clock();
      this.ready = new Promise((resolve, reject) => {
        this.resolveReady = resolve;
        this.rejectReady = reject;
      });
      this.done = this.receive().finally(() => { this.ended = this.clock(); });
      this.done.catch(error => this.rejectReady(error));
      this.ready.catch(() => {}); // Callers can also await done directly.
    }
    return this;
  }

  cancel() { this.controller.abort(); }

  bucket() {
    const time = (this.ended ?? this.clock()) - this.started;
    const index = Math.max(0, Math.floor(time / 500));
    while (this.buckets.length <= index) {
      this.buckets.push({ t_ms: this.buckets.length * 500, packets: 0, bytes: 0 });
    }
    return this.buckets[index];
  }

  stats() {
    const current = this.bucket();
    const elapsed = Math.max(1, (this.ended ?? this.clock()) - this.started - current.t_ms);
    const previous = this.buckets.at(-2);
    // Estimate the trailing half-second rate, interpolating the preceding bucket.
    const hz = 2 * (current.packets + (previous?.packets ?? 0) * (1 - Math.min(1, elapsed / 500)));
    return { bytes_received: this.bytes, packet_count: this.frames.packet_count,
      truncated_tail_bytes: this.frames.truncated_tail_bytes, instantaneous_hz: hz,
      timeline_buckets: this.buckets.map(bucket => ({ ...bucket })), reconnects: this.reconnects,
      dat_sha256: this.sha256 ?? null };
  }

  async write(file, chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset, this.bytes + offset);
      if (!bytesWritten) throw new Error('Local DAT write made no progress');
      offset += bytesWritten;
    }
    this.hash.update(chunk);
    const before = this.frames.packet_count;
    this.frames.push(chunk);
    const bucket = this.bucket();
    bucket.packets += this.frames.packet_count - before;
    bucket.bytes += chunk.length;
    this.bytes += chunk.length;
  }

  async receive() {
    const signal = this.controller.signal;
    await mkdir(dirname(this.localPath), { recursive: true });
    const file = await open(this.localPath, 'wx');
    try {
      for (;;) {
        signal.throwIfAborted();
        this.url.searchParams.set('offset', String(this.bytes));
        const res = await responseFor(this.url, signal, this.idleTimeoutMs).catch(() => null);
        if (res) {
          try {
            if (res.statusCode === 200) {
              if (res.headers['transfer-encoding'] !== 'chunked' ||
                  res.headers['content-type']?.split(';')[0] !== 'application/octet-stream') {
                throw new Error('Expected a chunked binary DAT stream');
              }
              this.resolveReady();
              const chunks = res[Symbol.asyncIterator]();
              for (;;) {
                const item = await chunks.next().catch(() => null);
                if (!item) break;
                if (item.done) {
                  if (!res.complete) break;
                  this.sha256 = this.hash.digest('hex');
                  this.ended = this.clock();
                  return this.stats();
                }
                await this.write(file, item.value);
              }
            } else if (res.statusCode < 500 && res.statusCode !== 408 && res.statusCode !== 429) {
              throw new Error('Stream HTTP ' + res.statusCode);
            }
          } finally { res.destroy(); }
        }
        this.reconnects++;
        await delay(this.retryMs, undefined, { signal });
      }
    } finally { await file.close(); }
  }
}
