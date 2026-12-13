import { readdirSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { InputError } from './plan.js';
import { segment } from './fleet.js';
import { AtomJsonStore } from './store.js';

export function timing(hz, seconds) {
  const delay_us = Math.round(1e6 / hz), count = Math.round(hz * seconds);
  if (![hz, seconds].every(n => Number.isFinite(n) && n > 0) || !(delay_us >= 1 && count >= 1 && count * delay_us < 2 ** 31)) {
    throw new InputError('Rate and duration must give a positive count and delay within the signed 32-bit timing limit');
  }
  return { count, delay_us };
}

export function fromTiming(count, delay_us) {
  if (![count, delay_us].every(n => Number.isSafeInteger(n) && n >= 1) || count * delay_us >= 2 ** 31) throw new InputError('Invalid TX timing');
  return { sample_rate_hz: 1e6 / delay_us, duration_s: count * delay_us / 1e6 };
}

const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPosition = v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const positiveInt = v => Number.isSafeInteger(v) && v > 0;
const modalities = ['wifi','mmv','robot','acoustic'];
const optionalFields = ['scenario','description','tags','environment'];

function isoBatch(value) {
  const match = /^(\d{4})[-/](\d{2})[-/](\d{2})$/.exec(value) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(value)
    ?? /^(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (!match) return null;
  const iso = (match[1].length === 2 ? '20' : '') + match.slice(1).join('-');
  const date = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(+date) && date.toISOString().slice(0,10) === iso ? iso : null;
}

export function batchTag(experimentBatch) {
  const batch = String(experimentBatch ?? '').trim(), date = isoBatch(batch);
  return date ? date.slice(2).replaceAll('-','') : batch.replace(/[^a-zA-Z0-9_.-]+/g,'-');
}
export const sampleKey = (batch, index) => index == null ? null : batchTag(batch) + '_' + String(index).padStart(3,'0');

export function rxAliasMap(profile) {
  const w = profile.wifi;
  return Object.fromEntries(w.rx_nodes.map((id,i) => [id, w.rx_aliases && Object.hasOwn(w.rx_aliases,id) ? w.rx_aliases[id] : 'rx'+(i+1)]));
}

function validateMetadata(p) {
  if (p.description !== undefined && typeof p.description !== 'string' ||
      p.scenario !== undefined && typeof p.scenario !== 'string' ||
      p.tags !== undefined && !(Array.isArray(p.tags) && p.tags.every(t => typeof t === 'string')) ||
      p.environment !== undefined && !(isRecord(p.environment) && ['location','notes'].every(key =>
        p.environment[key] === undefined || typeof p.environment[key] === 'string'))) throw new InputError('无效的实验说明、标签或环境');
  const w = p.wifi;
  if (w.rx_aliases !== undefined && !(isRecord(w.rx_aliases) && Object.keys(w.rx_aliases).every(id => w.rx_nodes.includes(id)))) {
    throw new InputError('RX 别名必须对应已选设备');
  }
  const aliases = Object.values(rxAliasMap(p)).map(v => segment(v,'RX alias'));
  if (new Set(aliases.map(v => v.toLowerCase())).size !== aliases.length) throw new InputError('RX 别名重复');
  if (w.tx_position !== undefined && !isPosition(w.tx_position) ||
      w.rx_positions !== undefined && !(isRecord(w.rx_positions) && Object.entries(w.rx_positions).every(([k,v]) =>
        aliases.includes(k) && isPosition(v)))) throw new InputError('设备坐标需要已选别名和三个有限数值');
  if (p.modal.includes('mmv') && !(isPosition(p.mmv?.position) && positiveInt(p.mmv.trace_sample_rate)) ||
      p.modal.includes('robot') && !(Number.isFinite(p.robot?.velocity) && p.robot.velocity > 0 && positiveInt(p.robot.sample_rate)) ||
      p.modal.includes('acoustic') && !positiveInt(p.acoustic?.frequency)) throw new InputError('协同模态的坐标、速率或频率无效');
}

function experimentFields(p) {
  return Object.fromEntries(optionalFields.filter(k => p[k] !== undefined).map(k => [k,structuredClone(p[k])]));
}

export function toExperimentDescriptor(profile, fleet) {
  const p = validateProfile(profile,fleet), w = p.wifi, aliases = rxAliasMap(p);
  const batch = isoBatch(p.experiment_batch);
  if (!batch) throw new InputError('导出 SensingData 需要有效的实验日期');
  function position(id, override) {
    const value = override ?? fleet.devices.find(d => d.id === id)?.position;
    if (!isPosition(value)) throw new InputError(id + ' 缺少三维坐标');
    return [...value];
  }
  const modal = modalities.filter(m => p.modal.includes(m));
  const out = { experiment_batch: batch, task: p.task, modal, index_range: p.index_range, ...experimentFields(p),
    wifi: { tx_position: position(w.tx_node,w.tx_position),
      rx_positions: Object.fromEntries(w.rx_nodes.map(id => {
        const alias=aliases[id], xyz=w.rx_positions && Object.hasOwn(w.rx_positions,alias) ? w.rx_positions[alias] : undefined;
        return [alias,position(id,xyz)];
      })),
      sample_rate: w.sample_rate_hz, bandwidth: w.bandwidth === 'HT20' ? 20000000 : 40000000 } };
  for (const key of modal.slice(1)) out[key] = p[key];
  return out;
}

export function fromExperimentDescriptor(input, fleet, options = {}) {
  if (!isRecord(input)) throw new InputError('实验 JSON 必须是对象');
  const batch = isoBatch(input.experiment_batch ?? input.experiment_branch ?? input.experiment_banch);
  if (!batch) throw new InputError('无效的实验日期');
  const wifi = input.wifi ?? input;
  const positions = Array.isArray(wifi.rx_positions)
    ? Object.fromEntries(wifi.rx_positions.map((v,i) => ['rx'+(i+1),v])) : wifi.rx_positions;
  if (!isRecord(positions) || !Object.keys(positions).length) throw new InputError('请提供 RX 坐标');
  const aliases = Object.keys(positions).sort((a,b) => a.localeCompare(b,'en',{numeric:true}));
  const capable = (d,role) => d.capabilities.includes('wifi5300_' + role);
  const receivers = fleet.devices.filter(d => capable(d,'rx'));
  const tx = fleet.devices.find(d => capable(d,'tx') && receivers.filter(rx => rx.id !== d.id).length >= aliases.length);
  if (!tx) throw new InputError('设备资产中的非重叠 TX / RX 数量不足');
  const rx = receivers.filter(d => d.id !== tx.id).slice(0,aliases.length).map(d => d.id);
  if (![20000000,40000000].includes(wifi.bandwidth)) throw new InputError('WiFi 带宽必须为 20 或 40 MHz');
  const modal = input.modal ?? ['wifi'];
  if (!Array.isArray(modal) || !modal.includes('wifi') || !modal.every(m => modalities.includes(m))) throw new InputError('无效的实验模态');
  const p = { schema_version:1, profile_id: options.profile_id ?? sampleKey(batch,1), mode:options.mode ?? 'mock',
    experiment_batch:batch, task:input.task, index_range:input.index_range, ...experimentFields(input),
    modal:modalities.filter(m => modal.includes(m)), wifi:{ channel:64, bandwidth:wifi.bandwidth === 20000000 ? 'HT20' : 'HT40+',
      tx_rate_hex:'0x4101', sample_rate_hz:wifi.sample_rate, duration_s:10, tx_node:tx.id, rx_nodes:rx,
      rx_aliases:Object.fromEntries(rx.map((id,i) => [id,aliases[i]])), tx_position:wifi.tx_position, rx_positions:positions } };
  for (const m of p.modal.slice(1)) p[m] = input[m];
  return validateProfile(p,fleet);
}

export function validateProfile(input, fleet) {
  if (input?.schema_version !== 1 || !['real','mock'].includes(input.mode)) throw new InputError('Expected a version 1 real or mock profile');
  const p = structuredClone(input);
  for (const field of ['profile_id', 'experiment_batch', 'task']) segment(p[field], field);
  const range = p.index_range;
  if (!Array.isArray(range) || range.length !== 2 || !range.every(n => Number.isInteger(n) && n >= 0 && n < 2 ** 31) ||
      range[1] < range[0]) throw new InputError('Invalid index range');
  if (!Array.isArray(p.modal) || !p.modal.includes('wifi')) throw new InputError('Profile must include WiFi');
  const w = p.wifi;
  if (!w || !Array.isArray(w.rx_nodes) || !w.rx_nodes.length || new Set([w.tx_node,...w.rx_nodes]).size !== 1 + w.rx_nodes.length) {
    throw new InputError('Specify one TX and unique RX nodes without overlap');
  }
  for (const [role, ids] of [['tx',[w.tx_node]], ['rx',w.rx_nodes]]) {
    for (const id of ids) if (!fleet.devices.find(d => d.id === id)?.capabilities.includes('wifi5300_' + role)) {
      throw new InputError('Unknown or incompatible ' + role + ' device ' + id);
    }
  }
  validateMetadata(p);
  timing(w.sample_rate_hz, w.duration_s);
  w.tx_rate_hex ??= '0x4101'; w.packet_length ??= 100; w.inject_mode ??= 1; w.pre_roll_ms ??= 200; w.post_roll_ms ??= 300;
  if (!Number.isInteger(w.channel) || w.channel < 1 || w.channel > 196 || !['HT20','HT40+','HT40-'].includes(w.bandwidth) ||
      !/^0x[0-9a-f]{1,8}$/i.test(w.tx_rate_hex) || !Number.isInteger(w.packet_length) || w.packet_length < 1 ||
      w.packet_length > 2304 || ![0,1].includes(w.inject_mode) ||
      ![w.pre_roll_ms,w.post_roll_ms].every(n => Number.isInteger(n) && n >= 0 && n < 2 ** 31)) throw new InputError('Invalid WiFi settings');
  p.analysis = { stall_zero_seconds: 2.5, min_packet_yield_ratio: 0.95, max_rx_imbalance_ratio: 0.35, min_antenna_snr_db: 15, ...p.analysis };
  if (!Number.isFinite(p.analysis.stall_zero_seconds) || p.analysis.stall_zero_seconds <= 0 ||
      ![p.analysis.min_packet_yield_ratio, p.analysis.max_rx_imbalance_ratio].every(n => Number.isFinite(n) && n >= 0 && n <= 1) ||
      !Number.isFinite(p.analysis.min_antenna_snr_db) || p.analysis.min_antenna_snr_db < 0 || p.analysis.min_antenna_snr_db > 60) {
    throw new InputError('Invalid analysis thresholds');
  }
  return p;
}

export const profilePath = (dir, id) => join(dir, segment(id, 'profile ID') + '.json');
export function loadProfile(dir, id, fleet) {
  const p = new AtomJsonStore(profilePath(dir,id)).load();
  if (!p) throw new InputError('Profile not found', 404);
  if (p.profile_id !== id) throw new InputError('Profile ID differs from filename');
  return validateProfile(p, fleet);
}
export function listProfiles(dir, fleet) {
  let files;
  try { files = readdirSync(dir); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return files.filter(f => f.endsWith('.json')).sort().map(f => loadProfile(dir, f.slice(0,-5), fleet));
}
export function selectProfile(profiles, id) {
  const profile = profiles.get(id);
  if (!profile) throw new InputError('Unknown profile',404);
  return structuredClone(profile);
}
export const saveProfile = (dir, p, fleet) => new AtomJsonStore(profilePath(dir,p.profile_id)).save(validateProfile(p,fleet));
export function deleteProfile(dir, id) {
  const path = profilePath(dir,id);
  if (!existsSync(path)) throw new InputError('Profile not found',404);
  unlinkSync(path);
}
