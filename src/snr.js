import { readFile } from 'node:fs/promises';

export const DEFAULT_MIN_ANTENNA_SNR_DB = 15;
export const MIN_USABLE_ANTENNAS = 2;

const LABELS = ['A', 'B', 'C'];
const TRIANGLE = [0, 1, 3, 6];
const round2 = v => Math.round(v * 100) / 100;

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

export function parseBfeeRecord(payloadInput) {
  const payload = toBuffer(payloadInput);
  if (!payload || payload.length < 20) return null;

  const timestamp_low = payload.readUInt32LE(0);
  const bfee_count = payload.readUInt16LE(4);
  const nrx = payload[8];
  const ntx = payload[9];
  if (nrx < 1 || nrx > 3 || ntx < 1 || ntx > 3) return null;

  const rssi_a = payload[10];
  const rssi_b = payload[11];
  const rssi_c = payload[12];
  const noise = payload.readInt8(13);
  const agc = payload[14];
  const antenna_sel = payload[15];
  const len = payload.readUInt16LE(16);
  const rate = payload.readUInt16LE(18);

  const calcLen = Math.floor((30 * (nrx * ntx * 16 + 3) + 7) / 8);
  if (len !== calcLen || payload.length < 20 + len) return null;

  const perm = [
    (antenna_sel & 0x3) + 1,
    ((antenna_sel >> 2) & 0x3) + 1,
    ((antenna_sel >> 4) & 0x3) + 1
  ];
  let validPerm = true;
  if (nrx > 1) {
    let sum = 0;
    const seen = new Set();
    for (let i = 0; i < nrx; i++) {
      sum += perm[i];
      seen.add(perm[i]);
    }
    validPerm = sum === TRIANGLE[nrx] && seen.size === nrx;
  }

  const bitData = payload.subarray(20, 20 + len);
  const csiSq = Array.from({ length: nrx }, () => new Float64Array(30));
  const entries = nrx * ntx;
  let bitIndex = 0;
  let totalCsiPwr = 0;

  for (let sc = 0; sc < 30; sc++) {
    bitIndex += 3;
    for (let j = 0; j < entries; j++) {
      const rem = bitIndex & 7;
      const byteIdx = bitIndex >> 3;
      const b0 = bitData[byteIdx];
      const b1 = byteIdx + 1 < len ? bitData[byteIdx + 1] : 0;
      const b2 = byteIdx + 2 < len ? bitData[byteIdx + 2] : 0;
      const rawR = ((b0 >> rem) | (b1 << (8 - rem))) & 0xff;
      const rawI = ((b1 >> rem) | (b2 << (8 - rem))) & 0xff;
      const real = rawR >= 128 ? rawR - 256 : rawR;
      const imag = rawI >= 128 ? rawI - 256 : rawI;
      bitIndex += 16;

      const p2 = real * real + imag * imag;
      totalCsiPwr += p2;

      const tx = j % ntx;
      if (tx === 0) {
        const rx = Math.floor(j / ntx);
        const phys = nrx > 1 && validPerm ? perm[rx] - 1 : rx;
        csiSq[phys][sc] = p2;
      }
    }
  }

  return {
    timestamp_low,
    bfee_count,
    nrx,
    ntx,
    rssi_a,
    rssi_b,
    rssi_c,
    noise,
    agc,
    antenna_sel,
    len,
    rate,
    perm,
    validPerm,
    totalCsiPwr,
    csiSq
  };
}

const scScratch = new Float64Array(30);

export function scaledCsiSnrDb(record) {
  if (!record || !(record.totalCsiPwr > 0)) return null;

  let rssiMag = 0;
  if (record.rssi_a !== 0) rssiMag += 10 ** (record.rssi_a / 10);
  if (record.rssi_b !== 0) rssiMag += 10 ** (record.rssi_b / 10);
  if (record.rssi_c !== 0) rssiMag += 10 ** (record.rssi_c / 10);
  if (!(rssiMag > 0)) return null;

  const totalRssDbm = 10 * Math.log10(rssiMag) - 44 - record.agc;
  const rssiPwr = 10 ** (totalRssDbm / 10);
  const scale = rssiPwr / (record.totalCsiPwr / 30);

  const noiseDb = record.noise === -127 ? -92 : record.noise;
  const thermalNoisePwr = 10 ** (noiseDb / 10);
  const quantErrorPwr = scale * record.nrx * record.ntx;
  const totalNoisePwr = thermalNoisePwr + quantErrorPwr;
  if (!(totalNoisePwr > 0)) return null;

  let mult = scale / totalNoisePwr;
  if (record.ntx === 2) mult *= 2;
  else if (record.ntx === 3) mult *= 10 ** 0.45;

  const out = new Array(record.nrx);
  for (let a = 0; a < record.nrx; a++) {
    const sq = record.csiSq[a];
    for (let sc = 0; sc < 30; sc++) {
      const val = sq[sc] * mult;
      scScratch[sc] = 10 * Math.log10(val > 1e-12 ? val : 1e-12);
    }
    scScratch.sort();
    out[a] = (scScratch[14] + scScratch[15]) / 2;
  }
  return out;
}

export function analyzeDatBuffer(bufferInput, options = {}) {
  const buf = toBuffer(bufferInput) ?? Buffer.alloc(0);
  const threshold_db = options.threshold_db ?? DEFAULT_MIN_ANTENNA_SNR_DB;
  const min_usable_antennas = options.min_usable_antennas ?? MIN_USABLE_ANTENNAS;

  let off = 0;
  let frames_total = 0;
  let frames_valid = 0;
  let invalid_perm_frames = 0;
  let maxNrx = 0;
  const perAnt = [[], [], []];

  while (off + 2 <= buf.length) {
    const fieldLen = buf.readUInt16BE(off);
    if (fieldLen < 1 || off + 2 + fieldLen > buf.length) break;
    const code = buf[off + 2];
    const payloadStart = off + 3;
    const payloadEnd = off + 2 + fieldLen;
    off = payloadEnd;

    if (code !== 0xbb) continue;
    frames_total++;

    const rec = parseBfeeRecord(buf.subarray(payloadStart, payloadEnd));
    if (!rec) continue;

    if (rec.nrx > maxNrx) maxNrx = rec.nrx;
    if (rec.nrx > 1 && !rec.validPerm) invalid_perm_frames++;

    const snrs = scaledCsiSnrDb(rec);
    if (!snrs) continue;

    frames_valid++;
    for (let a = 0; a < snrs.length; a++) {
      perAnt[a].push(snrs[a]);
    }
  }

  const nrx = maxNrx > 0 ? maxNrx : 3;
  const antennas = LABELS.map((label, i) => {
    const vals = perAnt[i];
    const n = vals.length;
    if (!n) {
      return { index: i + 1, label, snr_db: null, p10_db: null, mean_db: null, usable: false };
    }
    const sorted = Float64Array.from(vals).sort();
    const mid = n >> 1;
    const rawMedian = (n & 1) ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const rawP10 = sorted[Math.floor(n * 0.1)];
    let sum = 0;
    for (let k = 0; k < n; k++) sum += sorted[k];
    const rawMean = sum / n;
    const usable = rawMedian >= threshold_db;
    return {
      index: i + 1,
      label,
      snr_db: round2(rawMedian),
      p10_db: round2(rawP10),
      mean_db: round2(rawMean),
      usable
    };
  });

  const usable_count = antennas.filter(a => a.usable).length;

  return {
    threshold_db,
    min_usable_antennas,
    frames_total,
    frames_valid,
    invalid_perm_frames,
    nrx,
    usable_count,
    antennas
  };
}

export async function analyzeDatSnr(filePath, options = {}) {
  const buf = await readFile(filePath);
  return analyzeDatBuffer(buf, options);
}
