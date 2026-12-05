import { resolveSettings } from './ssh-ops.js';
import { AtomJsonStore } from './store.js';
import { InputError } from './plan.js';

export function segment(value, name) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,95}$/.test(value) ||
      /\.$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
    throw new InputError('Invalid ' + name);
  }
  return value;
}

export function resolveDevice(device, defaults = {}) {
  let cfg;
  try { cfg = resolveSettings(device, defaults); }
  catch (error) { throw new InputError(device.id + ' · ' + error.message); }
  return { ...device, username: cfg.ssh.username, password: cfg.ssh.password, agent_port: cfg.port,
    ssh_port: cfg.ssh.port, agent_remote_dir: cfg.dir, capture_remote_dir: cfg.captureDir, paths: cfg.paths };
}

export function validateFleet(fleet) {
  if (fleet?.schema_version !== 1 || !fleet.defaults || typeof fleet.defaults !== 'object' || Array.isArray(fleet.defaults) ||
      !Array.isArray(fleet.devices) || !fleet.devices.length) throw new InputError('Expected a version 1 fleet with devices and defaults');
  const ids = new Set(), endpoints = new Set();
  for (const device of fleet.devices) {
    const id = segment(device?.id, 'device ID').toLowerCase();
    if (ids.has(id)) throw new InputError('Duplicate device ID');
    ids.add(id);
    if (!Array.isArray(device.capabilities) || !device.capabilities.length ||
        !device.capabilities.every(v => typeof v === 'string' && v.length)) throw new InputError('Missing device capabilities');
    if (device.position !== undefined && !(Array.isArray(device.position) && device.position.length === 3 &&
        device.position.every(Number.isFinite))) throw new InputError('Expected three finite coordinates');
    const resolved = resolveDevice(device, fleet.defaults), endpoint = device.ip + ':' + resolved.agent_port;
    if (endpoints.has(endpoint)) throw new InputError('Duplicate agent endpoint');
    endpoints.add(endpoint);
  }
  return structuredClone(fleet);
}

export const loadFleet = path => validateFleet(new AtomJsonStore(path).load());
export const saveFleet = (path, fleet) => new AtomJsonStore(path).save(validateFleet(fleet));
