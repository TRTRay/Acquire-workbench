import { api, download, esc, icon } from './ui.js';

function field(label, name, value, numeric = false) {
  return `<label class="field">${label}<input name="${name}" value="${esc(value)}" ${numeric ? 'type="number" step="any"' : 'type="text"'} ${name === 'scenario' ? '' : 'required'}></label>`;
}

function coordinateRow(name, values, receiver = false) {
  return `<div class="coordinate-row ${receiver ? 'receiver' : ''}">
    ${receiver ? '<input aria-label="接收机 ID" class="rx-id" required value="' + esc(name) + '">' : '<strong>TX</strong>'}
    ${['X', 'Y', 'Z'].map((axis, i) => `<input type="number" step="any" aria-label="${esc(name)} ${axis} coordinate" value="${esc(values[i])}" required>`).join('')}
    ${receiver ? '<button type="button" class="remove" aria-label="删除接收机">×</button>' : '<span></span>'}</div>`;
}

export function mountEditor(container, state, onApplied, notify) {
  const revision = state.revision;
  let base = structuredClone(state.plan);
  let saving = false;
  function render() {
    const p = base, wifi = p.wifi || {}, robot = p.robot || {};
    const extra = p.modal.filter(m => !['wifi', 'robot'].includes(m));
    container.innerHTML = `<div class="page-title"><div><h1>实验方案</h1><p>设置本批次的元数据与设备</p></div>
      <div class="actions"><button id="import-plan">${icon('upload')}导入 JSON</button><button id="export-plan">${icon('download')}导出 JSON</button><button class="primary" id="apply-plan" type="submit" form="plan-form">${icon('check')}应用方案</button></div></div>
      <input type="file" accept="application/json,.json" id="plan-file" hidden>
      <div class="editor-grid"><form id="plan-form">
        <section class="card form-card"><div class="card-head"><div><h2>实验元数据</h2><p>批次、样本范围与模态</p></div></div>
        <div class="form-body"><div class="fields">${field('实验批次', 'experiment_batch', p.experiment_batch)}${field('任务', 'task', p.task)}</div>
        ${field('场景', 'scenario', p.scenario)}<div class="fields">${field('起始帧号', 'first', p.index_range[0], true)}${field('结束帧号', 'last', p.index_range[1], true)}</div>
        <fieldset><legend>模态</legend><div class="checks">${['wifi', 'robot'].map(m => `<label><input type="checkbox" name="enable_${m}" ${p.modal.includes(m) ? 'checked' : ''}>${m === 'wifi' ? 'WiFi' : 'Robot'}</label>`).join('')}</div></fieldset>
        ${extra.length ? '<p class="hint">协同模态元数据 · ' + extra.map(esc).join(', ') + '</p>' : ''}</div></section>
        <section class="card form-card" id="wifi-section"><div class="card-head"><div><h2>WiFi 参数</h2><p>设备三维坐标（米）</p></div>${icon('tx')}</div>
        <fieldset class="form-body"><div class="fields">${field('采样率 (Hz)', 'wifi_rate', wifi.sample_rate ?? 1000, true)}${field('带宽 (Hz)', 'bandwidth', wifi.bandwidth ?? 20000000, true)}</div>
        <div class="coordinate-row col-labels"><span>设备 ID</span><span>X</span><span>Y</span><span>Z</span><span></span></div>
        <div id="tx-pos">${coordinateRow('TX', Array.isArray(wifi.tx_position) ? wifi.tx_position : [0, 0, 0])}</div><div id="rx-pos">${Object.entries(wifi.rx_positions || { rx1: [1,0,0] }).map(([id, xyz]) => coordinateRow(id, Array.isArray(xyz) ? xyz : [], true)).join('')}</div>
        <button id="add-rx" type="button">+ 添加 RX</button></fieldset></section>
        <section class="card form-card" id="robot-section"><div class="card-head"><div><h2>机器人配置</h2><p>运动速度与轨迹采样</p></div>${icon('robot')}</div>
        <fieldset class="form-body"><div class="fields">${field('速度 (m/s)', 'velocity', robot.velocity ?? .4, true)}${field('采样率 (Hz)', 'robot_rate', robot.sample_rate ?? 10, true)}</div></fieldset></section>
      </form><aside class="card json-card"><div class="card-head"><div><h2>元数据预览</h2><p>实验 JSON</p></div>${icon('file')}</div><pre id="plan-json"></pre></aside></div>`;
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
        if (new Set(receivers.map(([id]) => id)).size !== receivers.length) throw new Error('接收机 ID 必须唯一。');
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
        if (file.size > 256 * 1024) throw new Error('文件超过 256 KiB');
        const imported = JSON.parse(await file.text());
        base = await api('validate', json('POST', imported)); render();
        notify('已导入 ' + file.name + '，应用方案后将更新控制台。', false);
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
