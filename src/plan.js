import { readFileSync } from 'node:fs';

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function defaultPlan() {
  const { experiment_batch, task, index_range, wifi, robot } =
    JSON.parse(readFileSync(new URL('../examples/template.json', import.meta.url)));
  return { experiment_batch, task, modal: ['wifi', 'robot'], index_range,
    scenario: 'Indoor tracking lab', wifi, robot };
}

function requireValue(condition, message) {
  if (!condition) throw new InputError(message);
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const positive = value => Number.isFinite(value) && value > 0;
const position = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);

export function validatePlan(plan) {
  requireValue(record(plan), 'The plan must be a JSON object.');
  for (const field of ['experiment_batch', 'task']) {
    requireValue(nonempty(plan[field]), field + ' must be a nonempty string.');
  }
  requireValue(plan.scenario === undefined || typeof plan.scenario === 'string', 'Scenario must be text.');
  requireValue(Array.isArray(plan.modal) && plan.modal.length && plan.modal.every(nonempty) &&
    new Set(plan.modal).size === plan.modal.length, 'Select at least one modality and use unique names.');
  const range = plan.index_range;
  requireValue(Array.isArray(range) && range.length === 2 && range.every(Number.isSafeInteger) &&
    range[0] >= 0 && range[1] >= range[0], 'Index range must contain two ordered, nonnegative integers.');
  if (plan.modal.includes('wifi')) {
    const wifi = plan.wifi;
    requireValue(record(wifi) && position(wifi.tx_position), 'WiFi TX needs three finite coordinates in metres.');
    requireValue(record(wifi.rx_positions) && Object.keys(wifi.rx_positions).length > 0,
      'WiFi needs at least one receiver.');
    for (const [id, xyz] of Object.entries(wifi.rx_positions)) {
      requireValue(/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id) && position(xyz),
        'Each receiver needs a unique alphanumeric ID (hyphens and underscores allowed) and three finite coordinates.');
    }
    requireValue(positive(wifi.sample_rate) && positive(wifi.bandwidth), 'WiFi sample rate and bandwidth must be positive.');
  }
  if (plan.modal.includes('robot')) {
    requireValue(record(plan.robot) && Number.isFinite(plan.robot.velocity) && plan.robot.velocity >= 0 &&
      positive(plan.robot.sample_rate), 'Robot velocity must be nonnegative and sample rate must be positive.');
  }
  return structuredClone(plan);
}

export function devicesFor(plan) {
  const devices = [];
  if (plan.modal.includes('wifi')) {
    const { tx_position, rx_positions, sample_rate, bandwidth } = plan.wifi;
    devices.push({ id: 'wifi.tx', label: 'WiFi transmitter', role: 'tx', node: 'TX', position: tx_position, sample_rate, bandwidth });
    for (const [node, xyz] of Object.entries(rx_positions)) {
      devices.push({ id: 'wifi.rx.' + node, label: 'Intel 5300 receiver', role: 'rx', node, position: xyz, sample_rate, bandwidth });
    }
  }
  if (plan.modal.includes('robot')) {
    devices.push({ id: 'robot', label: 'Trajectory node', role: 'robot', node: 'Robot',
      velocity: plan.robot.velocity, sample_rate: plan.robot.sample_rate });
  }
  return devices;
}
