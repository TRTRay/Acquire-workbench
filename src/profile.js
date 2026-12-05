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
  timing(w.sample_rate_hz, w.duration_s);
  w.packet_length ??= 100; w.inject_mode ??= 1; w.pre_roll_ms ??= 200; w.post_roll_ms ??= 300;
  if (!Number.isInteger(w.channel) || w.channel < 1 || w.channel > 196 || !['HT20','HT40+','HT40-'].includes(w.bandwidth) ||
      !/^0x[0-9a-f]{1,8}$/i.test(w.tx_rate_hex) || !Number.isInteger(w.packet_length) || w.packet_length < 1 ||
      w.packet_length > 2304 || ![0,1].includes(w.inject_mode) ||
      ![w.pre_roll_ms,w.post_roll_ms].every(n => Number.isInteger(n) && n >= 0 && n < 2 ** 31)) throw new InputError('Invalid WiFi settings');
  p.analysis = { stall_zero_seconds: 2.5, min_packet_yield_ratio: 0.95, max_rx_imbalance_ratio: 0.35, ...p.analysis };
  if (!Number.isFinite(p.analysis.stall_zero_seconds) || p.analysis.stall_zero_seconds <= 0 ||
      ![p.analysis.min_packet_yield_ratio, p.analysis.max_rx_imbalance_ratio].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) {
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
export const listProfiles = (dir, fleet) => readdirSync(dir).filter(f => f.endsWith('.json')).sort().map(f => loadProfile(dir, f.slice(0,-5), fleet));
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
