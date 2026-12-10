import { api, download, duration, esc, icon, sample, time } from './ui.js';
import { mountEditor } from './editor.js';
import { mountTopology } from './topology.js';

const initial = await api('state').catch(() => null);
if (initial?.profile_managed || initial?.selected_profile) {
  const { mountConsole } = await import('./console.js');
  mountConsole(initial);
} else {
// A legacy plan can also be active on a profile-capable controller.
api('profiles').then(profiles => {
  const picker = document.createElement('select');
  picker.id = 'profile-select';
  picker.setAttribute('aria-label','切换采集方案');
  picker.add(new Option('选择方案…',''));
  for (const p of profiles) picker.add(new Option(p.profile_id,p.profile_id));
  picker.onchange = async () => {
    try {
      if (picker.value) await api('profiles/' + encodeURIComponent(picker.value) + '/select',{method:'POST'});
      location.reload();
    } catch (error) { notify(error.message); }
  };
  const label = document.createElement('label');
  label.className='profile-picker'; label.append('方案 ',picker);
  document.querySelector('.mode').before(label);
}).catch(() => {});
const $ = selector => document.querySelector(selector);
document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon); });
const draw = mountTopology($('#topology'));
const steps = {
  idle: ['configure', '下发参数', 'upload'], configured: ['preflight', '采前自检', 'shield'],
  ready: ['start', '开始采集', 'play'], recording: ['stop', '停止采集', 'stop'],
  'stop-failed': ['stop', '重试停止', 'stop']
};
const phaseLabels = { idle: '待机', configuring: '正在配置', configured: '已配置',
  checking: '正在自检', ready: '就绪', starting: '正在备采', recording: '采集中',
  stopping: '正在停止', 'stop-failed': '停机未确认' };
let state, page, busy = false, connected = false, editorRevision, selectedManifest;
let requestId = 0, acceptedId = 0, snapshotSignature, noticeTimer;

function notify(message, error = true) {
  clearTimeout(noticeTimer);
  $('#notice').textContent = message;
  $('#notice').className = error ? 'error' : 'success';
  $('#notice').hidden = false;
  noticeTimer = setTimeout(() => { $('#notice').hidden = true; }, error ? 12000 : 6000);
}

function metric(label, value, caption, glyph, tone, id = '') {
  return `<article class="metric"><div class="metric-label">${label}<span class="metric-icon ${tone}">${icon(glyph)}</span></div>
    <strong ${id ? 'id="' + id + '"' : ''}>${esc(value)}</strong><small>${esc(caption)}</small></article>`;
}
function elapsed() {
  return state.active ? duration(state.active.started_at, state.active.stopped_at || Date.now()) : '00:00:00';
}
function control() {
  const step = steps[state.phase], el = $('#trigger');
  const exhausted = state.next_index === null && !state.active;
  el.disabled = busy || !connected || !step || !state.devices.length || exhausted;
  el.classList.toggle('danger', step?.[0] === 'stop');
  el.innerHTML = exhausted ? '已完成批次' : step ? icon(step[2]) + step[1] : esc(phaseLabels[state.phase]);
}
function events() {
  const category = $('#event-filter').value;
  const filtered = state.events.filter(entry => {
    const controller = ['system', 'plan', 'control'].includes(entry.source);
    return category === 'all' || (category === 'control' && controller) ||
      (category === 'device' && !controller) || (category === 'error' && entry.level === 'error');
  });
  $('#events').innerHTML = filtered.map(e => `<div class="event"><time>${time(e.at)}</time><i class="${esc(e.level)}"></i>
    <div><span class="source">${esc(e.source)}</span><span>${esc(e.message)}</span></div></div>`).join('') ||
    '<p class="empty-line">暂无匹配事件</p>';
}
function consoleView() {
  const { devices, plan, phase, history } = state, count = devices.length;
  const online = devices.filter(d => d.status !== 'error').length;
  const index = state.active?.sample_index ?? state.next_index;
  const extra = plan.modal.filter(m => !['wifi','robot'].includes(m));
  $('#scenario').innerHTML = `${icon('pin')}${esc(plan.scenario || '未指定场景')}`;
  const nodeSummary = ['tx', 'rx', 'robot'].map(role => {
    const total = devices.filter(d => d.role === role).length;
    return total ? total + ' ' + (role === 'robot' ? 'robot' : role.toUpperCase()) : '';
  }).filter(Boolean).join(' · ');
  $('#metrics').innerHTML = metric('实验批次', plan.experiment_batch, '任务 · ' + plan.task, 'folder', 'mint') +
    metric(state.active ? '当前帧' : '下一帧', sample(index), '序号范围 ' + plan.index_range.join(' – '), 'layers', 'blue') +
    metric('在线设备', online + ' / ' + count, nodeSummary || '尚无设备', 'activity', 'violet') +
    metric('采集用时', elapsed(), phaseLabels[phase], 'clock', 'orange', 'elapsed');
  $('#node-count').textContent = count;
  $('#devices').innerHTML = devices.map(d => `<details class="device"><summary>
    <span class="device-icon ${d.role}">${icon(d.role)}</span><span class="device-name"><strong>${esc(d.node.toUpperCase())}</strong><small>${esc(d.label)}</small></span>
    <span class="status ${esc(d.status)}"><i></i>${esc(d.status)}</span></summary>
    <div class="device-detail">${d.position ? 'XYZ · ' + d.position.map(esc).join(', ') + ' m<br>' : '速度 · ' + esc(d.velocity) + ' m/s<br>'}
    采样率 · ${esc(d.sample_rate)} Hz${d.bandwidth ? '<br>带宽 · ' + esc(d.bandwidth) + ' Hz' : ''}${d.detail ? '<br>' + esc(d.detail) : ''}</div></details>`).join('') ||
    '<p class="empty-line">请在实验方案中启用 WiFi 或 robot</p>';
  const note = { idle: '等待下发参数', configured: '等待采前自检', ready: '自检通过', recording: '正在采集' }[phase];
  $('#ready-note').innerHTML = icon('shield') + esc(note || phaseLabels[phase]) +
    (extra.length ? '<span class="extra">模态元数据 · ' + extra.map(esc).join(', ') + '</span>' : '');
  const latest = history[0];
  $('#preview').innerHTML = latest ? `<div class="preview-body"><span class="artifact-icon">${icon('files')}</span><strong>样本 #${sample(latest.sample_index)}</strong>
    <p>${latest.files} 个${latest.mode === 'mock' ? '模拟' : ''}文件 · ${time(latest.stopped_at)}</p><button data-manifest="${esc(latest.id)}">查看 Manifest ${icon('arrow')}</button></div>` :
    `<div class="preview-body"><span class="artifact-icon">${icon('folder')}</span><strong>尚无已采样本</strong><p>采集结束后可查看样本清单</p></div>`;
  events(); control(); draw(state);
}
function runsView() {
  $('#runs').innerHTML = `<div class="page-title"><div><h1>采集历史</h1><p>本次工作台会话的采集记录</p></div></div>
    <section class="card"><div class="card-head"><h2>已采次数</h2><span class="counter">${state.history.length}</span></div>
    ${state.history.length ? '<div class="table-wrap"><table><thead><tr><th>样本</th><th>实验批次</th><th>任务</th><th>本地开始时间</th><th>时长</th><th>文件数</th><th></th></tr></thead><tbody>' +
      state.history.map(r => `<tr><td class="mono">#${sample(r.sample_index)}</td><td>${esc(r.batch)}</td><td>${esc(r.task)}</td><td>${esc(new Date(r.started_at).toLocaleString())}</td>
      <td class="mono">${duration(r.started_at, r.stopped_at)}</td><td>${r.files}</td><td><button data-manifest="${esc(r.id)}">Manifest ${icon('arrow')}</button></td></tr>`).join('') + '</tbody></table></div>' :
      '<div class="preview-body"><span class="artifact-icon">' + icon('clock') + '</span><strong>暂无采集记录</strong><p>采集完成后在此查看样本与文件清单</p><a class="button" href="#console">打开控制台</a></div>'}</section>`;
}
function route() {
  const hash = location.hash.slice(1);
  page = hash === 'configs' ? 'plan' : ['plan','runs'].includes(hash) ? hash : 'console';
  for (const view of document.querySelectorAll('.view')) view.hidden = view.id !== page;
  for (const link of document.querySelectorAll('nav a')) {
    if (link.dataset.page === page) link.setAttribute('aria-current','page'); else link.removeAttribute('aria-current');
  }
  document.title = ({ console: '采集控制台', plan: '实验方案', runs: '采集历史' })[page] + ' · WiMap Acquire';
  if (!state) return;
  if (page === 'plan' && editorRevision !== state.revision) {
    editorRevision = state.revision;
    mountEditor($('#plan'), state, next => {
      accept(next, ++requestId);
      location.hash = 'console';
      notify('实验方案已应用，可以下发参数', false);
    }, notify);
  }
  if (page === 'console') consoleView();
  if (page === 'runs') runsView();
}
function accept(next, id) {
  if (next.selected_profile) { location.reload(); return; }
  if (id < acceptedId) return;
  acceptedId = id;
  connected = true;
  $('#connection').textContent = '控制器已连接';
  $('#connection').className = 'footer-right connected';
  const signature = JSON.stringify(next);
  if (signature === snapshotSignature) { if (page === 'console') control(); return; }
  snapshotSignature = signature;
  const first = !state;
  state = next;
  $('.mode').innerHTML = '<i></i>' + (state.mode === 'mock' ? '演示模式' : esc(state.mode) + ' mode');
  if (first) return route();
  if (page === 'console') consoleView();
  if (page === 'runs') runsView();
}
async function refresh() {
  const id = ++requestId;
  try { accept(await api('state'), id); }
  catch (e) {
    if (id < acceptedId) return;
    connected = false;
    $('#connection').textContent = '控制器断开，正在重连';
    $('#connection').className = 'footer-right';
    $('#trigger').disabled = true;
    if (!state) $('#scenario').textContent = '正在等待本机控制器…';
  }
}
$('#trigger').onclick = async () => {
  if (busy || !state || !steps[state.phase]) return;
  busy = true; control();
  const id = ++requestId;
  try { accept(await api('commands/' + steps[state.phase][0], { method: 'POST' }), id); }
  catch (e) { notify(e.message); await refresh(); }
  finally { busy = false; control(); }
};
document.addEventListener('click', async event => {
  const btn = event.target.closest('[data-manifest]');
  if (!btn) return;
  try {
    selectedManifest = await api('runs/' + btn.dataset.manifest);
    $('#manifest-caption').textContent = '样本 #' + sample(selectedManifest.sample_index) +
      (selectedManifest.mode === 'mock' ? ' · 模拟原始输出' : ' · 原始输出');
    $('#manifest-json').textContent = JSON.stringify(selectedManifest, null, 2);
    $('#manifest').showModal();
  } catch (e) { notify(e.message); }
});
$('#close-dialog').onclick = () => $('#manifest').close();
$('#download-manifest').onclick = () => download('sample-' + sample(selectedManifest.sample_index) + '-manifest.json', selectedManifest);
$('#event-filter').onchange = events;
window.onhashchange = route;
route();
async function poll() { await refresh(); setTimeout(poll, 1000); }
poll();
setInterval(() => {
  if (state?.active && page === 'console') { $('#elapsed').textContent = elapsed(); draw(state); }
}, 250);
}
