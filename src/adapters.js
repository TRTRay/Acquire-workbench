// Implement this transport contract per registered node. Times are UTC ISO strings.
// All calls may be asynchronous. Repeating stop(run) must be safe after a partial failure.
export class DeviceAdapter {
  async configure(device, plan) { throw new Error('Implement configure'); }
  async preflight() { throw new Error('Implement preflight'); }
  async start(run) { throw new Error('Implement start'); }
  async stop(run) { throw new Error('Implement stop'); }
}

export class MockAdapter extends DeviceAdapter {
  constructor(device) {
    super();
    this.device = device;
  }
  async configure(device) { this.device = structuredClone(device); }
  async preflight() { return { detail: 'Mock transport reachable' }; }
  async start(run) { this.activeId = run.id; }
  async stop(run) {
    if (this.activeId && this.activeId !== run.id) throw new Error('Run identifier mismatch');
    this.activeId = null;
    const { id, node, role, sample_rate } = this.device;
    const seconds = Math.max(0, Date.parse(run.stopped_at) - Date.parse(run.started_at)) / 1000;
    const file = role === 'rx' ? node + '.dat' : role === 'tx' ? 'transmitter.jsonl' : 'trajectory.csv';
    return { device_id: id, path: run.directory + '/' + file, sample_rate,
      estimated_samples: Math.floor(seconds * sample_rate), simulated: true };
  }
}
