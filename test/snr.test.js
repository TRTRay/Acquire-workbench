import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_MIN_ANTENNA_SNR_DB,
  MIN_USABLE_ANTENNAS,
  parseBfeeRecord,
  scaledCsiSnrDb,
  analyzeDatBuffer,
  analyzeDatSnr
} from '../src/snr.js';
import { analyzeRun } from '../src/analyzer.js';
import { validateProfile } from '../src/profile.js';
import { loadFleet } from '../src/fleet.js';

const fleet = loadFleet(new URL('../configs/fleet.json', import.meta.url));
const baseProfile = JSON.parse(readFileSync(new URL('../configs/profiles/mock-demo.json', import.meta.url), 'utf8'));

function writeByteAtBit(buf, bitIndex, val) {
  const u = val & 0xff;
  const byteIdx = bitIndex >> 3;
  const rem = bitIndex & 7;
  buf[byteIdx] |= (u << rem) & 0xff;
  if (rem > 0) buf[byteIdx + 1] |= u >> (8 - rem);
}

/**
 * Build a valid Intel 5300 0xbb record matching read_bfee.c layout.
 * `csi` is an array of length nrx (indexed by DMA slot before permutation),
 * where each element is `[re, im]` (broadcast across 30 subcarriers) or an
 * array of 30 `[re, im]` pairs. For ntx > 1, extra TX streams reuse the same entry.
 */
export function buildBfeeRecord({
  timestamp_low = 123456,
  bfee_count = 1,
  nrx = 3,
  ntx = 1,
  rssi_a = 40,
  rssi_b = 40,
  rssi_c = 40,
  noise = -92,
  agc = 30,
  perm = [1, 2, 3],
  rate = 0x4101,
  csi = [[40, 0], [40, 0], [40, 0]]
} = {}) {
  const len = Math.floor((30 * (nrx * ntx * 16 + 3) + 7) / 8);
  const payload = Buffer.alloc(20 + len);
  payload.writeUInt32LE(timestamp_low >>> 0, 0);
  payload.writeUInt16LE(bfee_count & 0xffff, 4);
  payload[8] = nrx;
  payload[9] = ntx;
  payload[10] = rssi_a;
  payload[11] = rssi_b;
  payload[12] = rssi_c;
  payload.writeInt8(noise, 13);
  payload[14] = agc;
  const p0 = (perm[0] ?? 1) - 1;
  const p1 = (perm[1] ?? 2) - 1;
  const p2 = (perm[2] ?? 3) - 1;
  payload[15] = (p0 & 0x3) | ((p1 & 0x3) << 2) | ((p2 & 0x3) << 4);
  payload.writeUInt16LE(len, 16);
  payload.writeUInt16LE(rate & 0xffff, 18);

  const bitData = payload.subarray(20);
  let bitIndex = 0;
  for (let sc = 0; sc < 30; sc++) {
    bitIndex += 3;
    for (let j = 0; j < nrx * ntx; j++) {
      const rx = Math.floor(j / ntx);
      const spec = csi[rx] ?? [0, 0];
      const pair = Array.isArray(spec[0]) ? spec[sc] : spec;
      const [re, im] = pair;
      writeByteAtBit(bitData, bitIndex, re);
      writeByteAtBit(bitData, bitIndex + 8, im);
      bitIndex += 16;
    }
  }

  const frame = Buffer.alloc(3 + payload.length);
  frame.writeUInt16BE(payload.length + 1, 0);
  frame[2] = 0xbb;
  payload.copy(frame, 3);
  return frame;
}

function matlabReferenceSnrDb({ nrx, ntx, rssi_a, rssi_b, rssi_c, noise, agc, csiPairs }) {
  let rssiMag = 0;
  for (const r of [rssi_a, rssi_b, rssi_c]) {
    if (r !== 0) rssiMag += 10 ** (r / 10);
  }
  const totalRss = 10 * Math.log10(rssiMag) - 44 - agc;
  const rssiPwr = 10 ** (totalRss / 10);
  let totalCsiPwr = 0;
  for (let sc = 0; sc < 30; sc++) {
    for (let rx = 0; rx < nrx; rx++) {
      const [re, im] = csiPairs[rx];
      totalCsiPwr += (re * re + im * im) * ntx;
    }
  }
  const scale = rssiPwr / (totalCsiPwr / 30);
  const noiseDb = noise === -127 ? -92 : noise;
  const totalNoisePwr = 10 ** (noiseDb / 10) + scale * nrx * ntx;
  let mult = scale / totalNoisePwr;
  if (ntx === 2) mult *= 2;
  else if (ntx === 3) mult *= 10 ** 0.45;
  return csiPairs.slice(0, nrx).map(([re, im]) => {
    const p2 = re * re + im * im;
    return 10 * Math.log10(Math.max(p2 * mult, 1e-12));
  });
}

test('parseBfeeRecord and scaledCsiSnrDb match MATLAB get_total_rss + get_scaled_csi formulas', () => {
  assert.equal(DEFAULT_MIN_ANTENNA_SNR_DB, 15);
  assert.equal(MIN_USABLE_ANTENNAS, 2);

  // Normal noise (-86 dBm) with asymmetric signed real/imag CSI across 3 antennas
  const csiPairs = [[12, -9], [-35, 20], [80, -60]];
  const frame = buildBfeeRecord({
    timestamp_low: 987654321,
    bfee_count: 42,
    nrx: 3,
    ntx: 1,
    rssi_a: 38,
    rssi_b: 45,
    rssi_c: 50,
    noise: -86,
    agc: 28,
    perm: [1, 2, 3],
    csi: csiPairs
  });
  assert.equal(frame.length, 215);
  const rec = parseBfeeRecord(frame.subarray(3));
  assert.ok(rec);
  assert.equal(rec.timestamp_low, 987654321);
  assert.equal(rec.bfee_count, 42);
  assert.equal(rec.nrx, 3);
  assert.equal(rec.ntx, 1);
  assert.equal(rec.noise, -86);
  assert.equal(rec.validPerm, true);

  const snrs = scaledCsiSnrDb(rec);
  const expected = matlabReferenceSnrDb({
    nrx: 3, ntx: 1, rssi_a: 38, rssi_b: 45, rssi_c: 50, noise: -86, agc: 28, csiPairs
  });
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(snrs[i] - expected[i]) < 1e-9, `ant ${i}: ${snrs[i]} vs ${expected[i]}`);
  }

  // Monitor-mode noise === -127 falls back to -92 dBm
  const monFrame = buildBfeeRecord({
    nrx: 3, ntx: 1, rssi_a: 42, rssi_b: 0, rssi_c: 47, noise: -127, agc: 32, csi: csiPairs
  });
  const monRec = parseBfeeRecord(monFrame.subarray(3));
  const monSnrs = scaledCsiSnrDb(monRec);
  const monExpected = matlabReferenceSnrDb({
    nrx: 3, ntx: 1, rssi_a: 42, rssi_b: 0, rssi_c: 47, noise: -127, agc: 32, csiPairs
  });
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(monSnrs[i] - monExpected[i]) < 1e-9);
  }

  // Ntx = 2 and Ntx = 3 scaling factors
  for (const ntx of [2, 3]) {
    const f = buildBfeeRecord({ nrx: 3, ntx, rssi_a: 40, rssi_b: 44, rssi_c: 46, noise: -90, agc: 30, csi: csiPairs });
    const r = parseBfeeRecord(f.subarray(3));
    const s = scaledCsiSnrDb(r);
    const e = matlabReferenceSnrDb({ nrx: 3, ntx, rssi_a: 40, rssi_b: 44, rssi_c: 46, noise: -90, agc: 30, csiPairs });
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(s[i] - e[i]) < 1e-9);
    }
  }
});

test('analyzeDatBuffer skips non-0xbb records, stops cleanly on truncated tails, and handles perm reordering', () => {
  // Build a non-0xbb record (code 0xc1, 10 payload bytes)
  const other = Buffer.alloc(2 + 11);
  other.writeUInt16BE(11, 0);
  other[2] = 0xc1;

  // Permuted valid frame: perm = [3, 1, 2]
  // DMA slot 0 -> physical antenna 3 (C): strong [90, 0]
  // DMA slot 1 -> physical antenna 1 (A): weak   [5, 0]
  // DMA slot 2 -> physical antenna 2 (B): medium [40, 0]
  const permFrame = buildBfeeRecord({
    rssi_a: 45, rssi_b: 45, rssi_c: 45, noise: -92, agc: 30,
    perm: [3, 1, 2],
    csi: [[90, 0], [5, 0], [40, 0]]
  });

  // Invalid perm frame: perm = [1, 1, 4] (sum is 6, but not distinct!)
  const badPermFrame = buildBfeeRecord({
    rssi_a: 45, rssi_b: 45, rssi_c: 45, noise: -92, agc: 30,
    perm: [1, 1, 4],
    csi: [[5, 0], [40, 0], [90, 0]]
  });

  // Truncated trailing bytes
  const truncated = permFrame.subarray(0, 47);

  const combined = Buffer.concat([other, permFrame, truncated]);
  const res = analyzeDatBuffer(combined);
  assert.equal(res.frames_total, 1);
  assert.equal(res.frames_valid, 1);
  assert.equal(res.invalid_perm_frames, 0);
  // Physical C should be strongest, B middle, A weakest
  assert.ok(res.antennas[2].snr_db > res.antennas[1].snr_db);
  assert.ok(res.antennas[1].snr_db > res.antennas[0].snr_db);
  assert.equal(res.antennas[0].usable, false);
  assert.equal(res.antennas[1].usable, true);
  assert.equal(res.antennas[2].usable, true);
  assert.equal(res.usable_count, 2);

  // Check invalid_perm_frames tracking without crashing
  const resBadPerm = analyzeDatBuffer(Buffer.concat([permFrame, badPermFrame]));
  assert.equal(resBadPerm.frames_total, 2);
  assert.equal(resBadPerm.frames_valid, 2);
  assert.equal(resBadPerm.invalid_perm_frames, 1);
});

test('15 dB threshold boundary, unrounded comparison, 2-decimal rounding, and missing antennas', () => {
  // Pick a frame and inspect its exact SNR so we can test exact boundary +/- epsilon
  const frame = buildBfeeRecord({
    nrx: 2, ntx: 1, rssi_a: 45, rssi_b: 45, rssi_c: 0, noise: -92, agc: 30,
    perm: [1, 2, 3],
    csi: [[10, 0], [50, 0]]
  });
  const rec = parseBfeeRecord(frame.subarray(3));
  const [exactA, exactB] = scaledCsiSnrDb(rec);

  // Threshold slightly above exactA (e.g. exactA + 0.004 so rounded display matches threshold, but raw < threshold)
  const rBelow = analyzeDatBuffer(frame, { threshold_db: exactA + 0.001 });
  assert.equal(rBelow.antennas[0].usable, false);
  assert.equal(rBelow.antennas[1].usable, true);
  assert.equal(rBelow.usable_count, 1);
  // Missing antenna C (nrx=2)
  assert.deepEqual(rBelow.antennas[2], {
    index: 3, label: 'C', snr_db: null, p10_db: null, mean_db: null, usable: false
  });
  assert.equal(rBelow.nrx, 2);

  // Exact match threshold === exactA -> usable: true
  const rExact = analyzeDatBuffer(frame, { threshold_db: exactA });
  assert.equal(rExact.antennas[0].usable, true);
  assert.equal(rExact.usable_count, 2);
  assert.equal(rExact.antennas[0].snr_db, Math.round(exactA * 100) / 100);
  assert.equal(rExact.antennas[1].snr_db, Math.round(exactB * 100) / 100);

  // Explicitly test 14.99 vs 15.00 threshold boundary
  const r1499 = analyzeDatBuffer(frame, { threshold_db: exactA + 0.01 });
  assert.equal(r1499.antennas[0].usable, false);
  const r1500 = analyzeDatBuffer(frame, { threshold_db: exactA - 0.0001 });
  assert.equal(r1500.antennas[0].usable, true);
});

test('analyzeRun enforces Option A antenna SNR rules without recommending NIC reset', () => {
  const rxBase = {
    device_id: 'rx1',
    sha256_ok: true,
    bytes_received: 21500,
    packet_count: 100,
    truncated_tail_bytes: 0,
    timeline_buckets: [{ t_ms: 0, packets: 50 }, { t_ms: 500, packets: 50 }]
  };
  const mkSnr = usable_count => ({
    threshold_db: 15,
    min_usable_antennas: 2,
    frames_total: 100,
    frames_valid: 100,
    invalid_perm_frames: 0,
    nrx: 3,
    usable_count,
    antennas: [
      { index: 1, label: 'A', snr_db: usable_count >= 1 ? 20 : 5, p10_db: 18, mean_db: 20, usable: usable_count >= 1 },
      { index: 2, label: 'B', snr_db: usable_count >= 2 ? 22 : 8, p10_db: 20, mean_db: 22, usable: usable_count >= 2 },
      { index: 3, label: 'C', snr_db: usable_count >= 3 ? 25 : 10, p10_db: 23, mean_db: 25, usable: usable_count >= 3 }
    ]
  });
  const run = rx => analyzeRun({
    expected_count: 100,
    sample_rate_hz: 100,
    duration_s: 1,
    tx_result: { exit_code: 0 },
    rx_results: [rx]
  });

  // 3/3 usable -> valid
  const r3 = run({ ...rxBase, antenna_snr: mkSnr(3) });
  assert.equal(r3.verdict, 'valid');
  assert.deepEqual(r3.reasons, []);

  // 2/3 usable -> valid (Option A)
  const r2 = run({ ...rxBase, antenna_snr: mkSnr(2) });
  assert.equal(r2.verdict, 'valid');
  assert.deepEqual(r2.reasons, []);

  // 1/3 usable -> invalid with low_antenna_snr, NOT in reset_recommended_nodes
  const r1 = run({ ...rxBase, antenna_snr: mkSnr(1) });
  assert.equal(r1.verdict, 'invalid');
  assert.equal(r1.reasons.length, 1);
  assert.equal(r1.reasons[0].code, 'low_antenna_snr');
  assert.equal(r1.reasons[0].severity, 'error');
  assert.equal(r1.reasons[0].node_id, 'rx1');
  assert.equal(r1.reasons[0].metrics.usable_count, 1);
  assert.equal(r1.reasons[0].metrics.min_usable_antennas, 2);
  assert.equal(r1.reasons[0].metrics.threshold_db, 15);
  assert.deepEqual(r1.reset_recommended_nodes, []);

  // Absent antenna_snr -> backward-compatible valid
  const rNone = run(rxBase);
  assert.equal(rNone.verdict, 'valid');
  assert.deepEqual(rNone.reasons, []);
});

test('validateProfile defaults min_antenna_snr_db to 15 and validates [0, 60] bounds', () => {
  const omitted = structuredClone(baseProfile);
  delete omitted.analysis.min_antenna_snr_db;
  const validated = validateProfile(omitted, fleet);
  assert.equal(validated.analysis.min_antenna_snr_db, 15);
  assert.equal(validated.wifi.channel, 64);
  assert.equal(validated.wifi.bandwidth, 'HT20');
  assert.equal(validated.wifi.tx_rate_hex, '0x4101');

  for (const ok of [0, 15, 22.5, 60]) {
    const p = validateProfile({ ...omitted, analysis: { ...omitted.analysis, min_antenna_snr_db: ok } }, fleet);
    assert.equal(p.analysis.min_antenna_snr_db, ok);
  }
  for (const bad of [-0.1, -5, 60.1, 100, NaN, Infinity, -Infinity, '15', null]) {
    assert.throws(
      () => validateProfile({ ...omitted, analysis: { ...omitted.analysis, min_antenna_snr_db: bad } }, fleet),
      /Invalid analysis thresholds/
    );
  }
});

const realDatPath = 'C:\\Personal\\Workspace\\resources\\datasets\\raw\\csi\\250406_rx1\\250406_001.dat';
test('real DAT parity and performance (< 500 ms)', { skip: !existsSync(realDatPath) }, async () => {
  const t0 = performance.now();
  const res = await analyzeDatSnr(realDatPath, { threshold_db: 15 });
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 500, `Expected < 500 ms, took ${elapsedMs.toFixed(1)} ms`);
  assert.ok(res.frames_total > 0);
  assert.equal(res.frames_valid, res.frames_total);
  assert.equal(res.nrx, 3);
  assert.equal(res.antennas.length, 3);
  for (const ant of res.antennas) {
    assert.ok(Number.isFinite(ant.snr_db), `Antenna ${ant.label} snr_db should be finite`);
    assert.ok(Number.isFinite(ant.p10_db), `Antenna ${ant.label} p10_db should be finite`);
    assert.ok(Number.isFinite(ant.mean_db), `Antenna ${ant.label} mean_db should be finite`);
    assert.equal(ant.usable, ant.snr_db >= 15);
  }
});
