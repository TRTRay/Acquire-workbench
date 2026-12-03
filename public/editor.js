import { api, download, esc, icon } from './ui.js';

function field(label, name, value, numeric = false) {
  return `<label class="field">${label}<input name="${name}" value="${esc(value)}" ${numeric ? 'type="number" step="any"' : 'type="text"'} ${name === 'scenario' ? '' : 'required'}></label>`;
}

function coordinateRow(name, values, receiver = false) {
  return `<div class="coordinate-row ${receiver ? 'receiver' : ''}">
    ${receiver ? '<input aria-label="Receiver ID" class="rx-id" required value="' + esc(name) + '">' : '<strong>TX</strong>'}
    ${['X', 'Y', 'Z'].map((axis, i) => `<input type="number" step="any" aria-label="${esc(name)} ${axis} coordinate" value="${esc(values[i])}" required>`).join('')}
    ${receiver ? '<button type="button" class="remove" aria-label="Remove receiver">×</button>' : '<span></span>'}</div>`;
}

export function mountEditor(container, state, onApplied, notify) {
  const revision = state.revision;
  let base = structuredClone(state.plan);
  let saving = false;
  function render() {
    const p = base, wifi = p.wifi || {}, robot = p.robot || {};
    const extra = p.modal.filter(m => !['wifi', 'robot'].includes(m));
    container.innerHTML = `<div class="page-title"><div><h1>Experiment plan</h1><p>Configure the metadata and devices for your acquisition batch.</p></div>
      <div class="actions"><button id="import-plan">${icon('upload')}Import JSON</button><button id="export-plan">${icon('download')}Export JSON</button><button class="primary" id="apply-plan" type="submit" form="plan-form">${icon('check')}Apply plan</button></div></div>
      <input type="file" accept="application/json,.json" id="plan-file" hidden>
      <div class="editor-grid"><form id="plan-form">
        <section class="card form-card"><div class="card-head"><div><h2>Experiment metadata</h2><p>Batch identity, sampling range and active modalities</p></div></div>
        <div class="form-body"><div class="fields">${field('Experiment batch', 'experiment_batch', p.experiment_batch)}${field('Task', 'task', p.task)}</div>
        ${field('Scenario', 'scenario', p.scenario)}<div class="fields">${field('First sample index', 'first', p.index_range[0], true)}${field('Last sample index', 'last', p.index_range[1], true)}</div>
        <fieldset><legend>Modalities</legend><div class="checks">${['wifi', 'robot'].map(m => `<label><input type="checkbox" name="enable_${m}" ${p.modal.includes(m) ? 'checked' : ''}>${m === 'wifi' ? 'WiFi' : 'Robot'}</label>`).join('')}</div></fieldset>
        ${extra.length ? '<p class="hint">Metadata-only modalities · ' + extra.map(esc).join(', ') + '</p>' : ''}</div></section>
        <section class="card form-card" id="wifi-section"><div class="card-head"><div><h2>WiFi configuration</h2><p>Device positions use X, Y and Z in metres.</p></div>${icon('tx')}</div>
        <fieldset class="form-body"><div class="fields">${field('Sample rate (Hz)', 'wifi_rate', wifi.sample_rate ?? 1000, true)}${field('Bandwidth (Hz)', 'bandwidth', wifi.bandwidth ?? 20000000, true)}</div>
        <div class="coordinate-row col-labels"><span>Device ID</span><span>X</span><span>Y</span><span>Z</span><span></span></div>
        <div id="tx-pos">${coordinateRow('TX', Array.isArray(wifi.tx_position) ? wifi.tx_position : [0, 0, 0])}</div><div id="rx-pos">${Object.entries(wifi.rx_positions || { rx1: [1,0,0] }).map(([id, xyz]) => coordinateRow(id, Array.isArray(xyz) ? xyz : [], true)).join('')}</div>
        <button id="add-rx" type="button">+ Add receiver</button></fieldset></section>
        <section class="card form-card" id="robot-section"><div class="card-head"><div><h2>Robot configuration</h2><p>Motion and trajectory sampling</p></div>${icon('robot')}</div>
        <fieldset class="form-body"><div class="fields">${field('Velocity (m/s)', 'velocity', robot.velocity ?? .4, true)}${field('Sample rate (Hz)', 'robot_rate', robot.sample_rate ?? 10, true)}</div></fieldset></section>
      </form><aside class="card json-card"><div class="card-head"><div><h2>Metadata preview</h2><p>Experiment JSON</p></div>${icon('file')}</div><pre id="plan-json"></pre></aside></div>`;
    const form = container.querySelector('form');
    const els = form.elements;
    const readPosition = row => [...row.querySelectorAll('input[type=number]')].map(input => input.valueAsNumber);
    function draft() {
      const value = structuredClone(base);
      value.experiment_batch = els.experiment_batch.value;
      value.task = els.task.value;
      if (els.scenario.value || 'scenario' in value) value.scenario = els.scenario.value;
      value.index_range = [els.first.valueAsNumber, els.last.valueAsNumber];
      for (const modality of ['wifi', 'robot']) {
        if (els['enable_' + modality].checked && !value.modal.includes(modality)) value.modal.push(modality);
        if (!els['enable_' + modality].checked) value.modal = value.modal.filter(m => m !== modality);
      }
      if (value.modal.includes('wifi')) {
        const receivers = [...form.querySelectorAll('.receiver')].map(row => [row.querySelector('.rx-id').value, readPosition(row)]);
        if (new Set(receivers.map(([id]) => id)).size !== receivers.length) throw new Error('Receiver IDs must be unique.');
        value.wifi = { ...value.wifi, tx_position: readPosition(form.querySelector('#tx-pos')),
          rx_positions: Object.fromEntries(receivers), sample_rate: els.wifi_rate.valueAsNumber, bandwidth: els.bandwidth.valueAsNumber };
      }
      if (value.modal.includes('robot')) value.robot = { ...value.robot, velocity: els.velocity.valueAsNumber, sample_rate: els.robot_rate.valueAsNumber };
      return value;
    }
    function preview() {
      for (const m of ['wifi', 'robot']) {
        const section = form.querySelector('#' + m + '-section');
        section.hidden = !els['enable_' + m].checked;
        section.querySelector('fieldset').disabled = section.hidden;
      }
      try { container.querySelector('#plan-json').textContent = JSON.stringify(draft(), null, 2); }
      catch (error) { container.querySelector('#plan-json').textContent = error.message; }
    }
    form.oninput = preview;
    form.onclick = event => {
      if (event.target.closest('.remove')) { event.target.closest('.receiver').remove(); preview(); }
      if (event.target.closest('#add-rx')) {
        const ids = [...form.querySelectorAll('.rx-id')].map(i => i.value);
        let n = 1;
        while (ids.includes('rx' + n)) n++;
        form.querySelector('#rx-pos').insertAdjacentHTML('beforeend', coordinateRow('rx' + n, [0,0,0], true));
        preview(); form.querySelector('.receiver:last-child input').focus();
      }
    };
    const json = (method, data) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    form.onsubmit = async event => {
      event.preventDefault();
      if (saving) return;
      saving = true;
      container.querySelector('#apply-plan').disabled = true;
      try { onApplied(await api('plan', json('PUT', { revision, plan: draft() }))); }
      catch (e) { notify(e.message); }
      finally { saving = false; container.querySelector('#apply-plan').disabled = false; }
    };
    container.querySelector('#import-plan').onclick = () => container.querySelector('#plan-file').click();
    container.querySelector('#plan-file').onchange = async event => {
      const file = event.target.files[0];
      if (!file) return;
      try {
        if (file.size > 256 * 1024) throw new Error('Plan exceeds 256 KiB.');
        const imported = JSON.parse(await file.text());
        base = await api('validate', json('POST', imported)); render();
        notify('Imported ' + file.name + '. Apply the plan to update the console.', false);
      } catch (e) { notify(e.message); event.target.value = ''; }
    };
    container.querySelector('#export-plan').onclick = async () => {
      if (!form.reportValidity()) return;
      try { download('experiment.json', await api('validate', json('POST', draft()))); }
      catch (e) { notify(e.message); }
    };
    preview();
  }
  render();
}
