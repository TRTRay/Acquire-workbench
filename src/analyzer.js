const defaults = { stall_zero_seconds: 2.5, min_packet_yield_ratio: 0.95, max_rx_imbalance_ratio: 0.35, min_antenna_snr_db: 15, min_usable_antennas: 2 };
export const stallThreshold = (seconds, hz) => Math.max(seconds, 4096 / (215 * hz) + 1);

export function zeroIntervals(buckets, start, end) {
  let cursor = start, longest = 0;
  for (const b of buckets) {
    if (b.packets <= 0 || b.t_ms + 500 <= start || b.t_ms >= end) continue;
    longest = Math.max(longest, b.t_ms - cursor);
    cursor = Math.max(cursor, Math.min(end, b.t_ms + 500));
  }
  const trailing = Math.max(0, end - cursor);
  return { longest: Math.max(longest, trailing), trailing };
}

export function analyzeRun(input) {
  const { expected_count: expected, sample_rate_hz: hz, tx_result: tx = {}, rx_results: receivers = [] } = input;
  const config = { ...defaults, ...input.analysis_config }, reasons = [], reset = new Set();
  const id = r => r.node_id ?? r.device_id;
  const add = (code, node_id, message, metrics = {}, severity = 'error') => reasons.push({ code, severity, node_id, message, metrics });
  for (const r of receivers) {
    if (r.sha256_ok !== true || !(r.bytes_received > 0) || r.truncated_tail_bytes !== 0) {
      add('integrity', id(r), 'Incomplete or unverified DAT', { bytes_received: r.bytes_received, sha256_ok: r.sha256_ok, truncated_tail_bytes: r.truncated_tail_bytes });
    }
  }
  if (input.aborted || tx.aborted) add('aborted_by_user', null, 'Acquisition aborted by operator');
  else if (tx.exit_code !== 0) add('tx_incomplete', tx.node_id ?? null, 'TX did not complete', { exit_code: tx.exit_code });
  const limit = stallThreshold(config.stall_zero_seconds, hz);
  const elapsed = new Date(tx.stopped_at).getTime() - new Date(tx.started_at).getTime();
  for (const r of receivers) {
    const [start,end] = r.tx_window_ms ?? [0, Number.isFinite(elapsed) ? elapsed : input.duration_s * 1000];
    const { longest } = zeroIntervals(r.timeline_buckets ?? [], start, end);
    if (longest >= limit * 1000) {
      add('rx_stall', id(r), 'No new frames during TX', { zero_seconds: longest / 1000, effective_stall_s: limit });
      reset.add(id(r));
    }
  }
  for (const r of receivers) {
    const ratio = r.packet_count / expected;
    if (ratio < config.min_packet_yield_ratio) {
      add('low_packet_yield', id(r), 'Packet yield below threshold', { ratio, expected, packet_count: r.packet_count });
      if (ratio <= 0.05) reset.add(id(r));
    }
  }
  if (receivers.length > 1) {
    const counts = receivers.map(r => r.packet_count).sort((a,b) => a-b);
    const median = (counts[Math.floor((counts.length-1)/2)] + counts[Math.floor(counts.length/2)]) / 2;
    for (const r of receivers) {
      const deviation = median ? Math.abs(r.packet_count - median) / median : r.packet_count ? Infinity : 0;
      if (deviation > config.max_rx_imbalance_ratio) add('rx_imbalance', id(r), 'Packet count differs from RX median',
        { median, packet_count: r.packet_count }, 'warning');
    }
  }
  for (const r of receivers) {
    if (r.antenna_snr && Number.isFinite(r.antenna_snr.usable_count)) {
      const minUsable = r.antenna_snr.min_usable_antennas ?? config.min_usable_antennas ?? 2;
      if (r.antenna_snr.usable_count < minUsable) {
        add('low_antenna_snr', id(r), 'Usable antennas below ' + minUsable, {
          usable_count: r.antenna_snr.usable_count,
          min_usable_antennas: minUsable,
          threshold_db: r.antenna_snr.threshold_db ?? config.min_antenna_snr_db,
          antennas: r.antenna_snr.antennas
        });
      }
    }
  }
  const verdict = reasons.some(r => r.severity === 'error') ? 'invalid' : 'valid';
  return { verdict, auto_tagged: true, reasons, reset_recommended_nodes: [...reset],
    summary: receivers.map(r => id(r) + ' ' + r.packet_count + '/' + expected + ' (' + (100*r.packet_count/expected).toFixed(1) + '%)').join(' · ') };
}
