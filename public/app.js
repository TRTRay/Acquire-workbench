import { api, download, duration, esc, icon, sample, time } from './ui.js';
import { mountEditor } from './editor.js';
import { mountTopology } from './topology.js';

const initial = await api('state').catch(() => null);
if (initial?.selected_profile) {
  const { mountConsole } = await import('./console.js');
  mountConsole(initial);
} else {
// A legacy plan can also be active on a profile-capable controller.
api('profiles').then(profiles => {
  const picker = document.createElement('select');
  picker.setAttribute('aria-label','Switch to capture profile');
  picker.add(new Option('Switch to profile…',''));
  for (const p of profiles) picker.add(new Option(p.profile_id,p.profile_id));
  picker.onchange = async () => {
    try {
      if (picker.value) await api('profiles/' + encodeURIComponent(picker.value) + '/select',{method:'POST'});
      location.reload();
    } catch (error) { notify(error.message); }
  };
  document.querySelector('.mode').before(picker);
}).catch(() => {});
const $ = selector => document.querySelector(selector);
document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon); });
const draw = mountTopology($('#topology'));
const steps = {
  idle: ['configure', 'Push parameters', 'upload'], configured: ['preflight', 'Run pre-flight', 'shield'],
  ready: ['start', 'Start acquisition', 'play'], recording: ['stop', 'Stop acquisition', 'stop'],
  'stop-failed': ['stop', 'Retry stop', 'stop']
};
const phaseLabels = { idle: 'Standby', configuring: 'Pushing parameters', configured: 'Parameters applied',
  checking: 'Checking devices', ready: 'Ready', starting: 'Starting', recording: 'Recording',
  stopping: 'Stopping', 'stop-failed': 'Stop incomplete' };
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
  el.innerHTML = exhausted ? 'Range complete' : step ? icon(step[2]) + step[1] : esc(phaseLabels[state.phase]);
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
    '<p class="empty-line">No matching events.</p>';
}
function consoleView() {
  const { devices, plan, phase, history } = state, count = devices.length;
  const online = devices.filter(d => d.status !== 'error').length;
  const index = state.active?.sample_index ?? state.next_index;
  const extra = plan.modal.filter(m => !['wifi','robot'].includes(m));
  $('#scenario').innerHTML = `${icon('pin')}${esc(plan.scenario || 'Unspecified scenario')}`;
  const nodeSummary = ['tx', 'rx', 'robot'].map(role => {
    const total = devices.filter(d => d.role === role).length;
    return total ? total + ' ' + (role === 'robot' ? 'robot' : role.toUpperCase()) : '';
  }).filter(Boolean).join(' · ');
  $('#metrics').innerHTML = metric('Experiment batch', plan.experiment_batch, 'Task · ' + plan.task, 'folder', 'mint') +
    metric(state.active ? 'Current sample' : 'Next sample', sample(index), 'Index range ' + plan.index_range.join(' – '), 'layers', 'blue') +
    metric('Devices online', online + ' / ' + count, nodeSummary || 'No acquisition nodes', 'activity', 'violet') +
    metric('Capture time', elapsed(), phaseLabels[phase], 'clock', 'orange', 'elapsed');
  $('#node-count').textContent = count;
  $('#devices').innerHTML = devices.map(d => `<details class="device"><summary>
    <span class="device-icon ${d.role}">${icon(d.role)}</span><span class="device-name"><strong>${esc(d.node.toUpperCase())}</strong><small>${esc(d.label)}</small></span>
    <span class="status ${esc(d.status)}"><i></i>${esc(d.status)}</span></summary>
    <div class="device-detail">${d.position ? 'XYZ · ' + d.position.map(esc).join(', ') + ' m<br>' : 'Velocity · ' + esc(d.velocity) + ' m/s<br>'}
    Sample rate · ${esc(d.sample_rate)} Hz${d.bandwidth ? '<br>Bandwidth · ' + esc(d.bandwidth) + ' Hz' : ''}${d.detail ? '<br>' + esc(d.detail) : ''}</div></details>`).join('') ||
    '<p class="empty-line">Enable WiFi or robot in the experiment plan.</p>';
  const note = { idle: 'Awaiting parameter push', configured: 'Awaiting pre-flight check', ready: 'Pre-flight checks passed', recording: 'Acquisition in progress' }[phase];
  $('#ready-note').innerHTML = icon('shield') + esc(note || phaseLabels[phase]) +
    (extra.length ? '<span class="extra">Metadata only · ' + extra.map(esc).join(', ') + '</span>' : '');
  const latest = history[0];
  $('#preview').innerHTML = latest ? `<div class="preview-body"><span class="artifact-icon">${icon('files')}</span><strong>Sample ${sample(latest.sample_index)}</strong>
    <p>${latest.files} ${latest.mode === 'mock' ? 'simulated ' : ''}artifact paths · ${time(latest.stopped_at)}</p><button data-manifest="${esc(latest.id)}">View manifest ${icon('arrow')}</button></div>` :
    `<div class="preview-body"><span class="artifact-icon">${icon('folder')}</span><strong>Awaiting first capture</strong><p>Stop a sample to preview its output manifest.</p></div>`;
  events(); control(); draw(state);
}
function runsView() {
  $('#runs').innerHTML = `<div class="page-title"><div><h1>Run history</h1><p>Completed captures in this workbench session.</p></div></div>
    <section class="card"><div class="card-head"><h2>Completed runs</h2><span class="counter">${state.history.length}</span></div>
    ${state.history.length ? '<div class="table-wrap"><table><thead><tr><th>Sample</th><th>Experiment batch</th><th>Task</th><th>Started (local)</th><th>Duration</th><th>Artifacts</th><th></th></tr></thead><tbody>' +
      state.history.map(r => `<tr><td class="mono">#${sample(r.sample_index)}</td><td>${esc(r.batch)}</td><td>${esc(r.task)}</td><td>${esc(new Date(r.started_at).toLocaleString())}</td>
      <td class="mono">${duration(r.started_at, r.stopped_at)}</td><td>${r.files}</td><td><button data-manifest="${esc(r.id)}">Manifest ${icon('arrow')}</button></td></tr>`).join('') + '</tbody></table></div>' :
      '<div class="preview-body"><span class="artifact-icon">' + icon('clock') + '</span><strong>No completed runs</strong><p>Completed samples and their manifests appear here.</p><a class="button" href="#console">Open console</a></div>'}</section>`;
}
function route() {
  const hash = location.hash.slice(1);
  page = ['plan','runs'].includes(hash) ? hash : 'console';
  for (const view of document.querySelectorAll('.view')) view.hidden = view.id !== page;
  for (const link of document.querySelectorAll('nav a')) {
    if (link.dataset.page === page) link.setAttribute('aria-current','page'); else link.removeAttribute('aria-current');
  }
  document.title = ({ console: 'Acquisition console', plan: 'Experiment plan', runs: 'Run history' })[page] + ' · WiMap Acquire';
  if (!state) return;
  if (page === 'plan' && editorRevision !== state.revision) {
    editorRevision = state.revision;
    mountEditor($('#plan'), state, next => {
      accept(next, ++requestId);
      location.hash = 'console';
      notify('Plan applied. The device registry is ready for parameter push.', false);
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
  $('#connection').textContent = 'Controller connected';
  $('#connection').className = 'footer-right connected';
  const signature = JSON.stringify(next);
  if (signature === snapshotSignature) { if (page === 'console') control(); return; }
  snapshotSignature = signature;
  const first = !state;
  state = next;
  $('.mode').innerHTML = '<i></i>' + (state.mode === 'mock' ? 'Demo mode' : esc(state.mode) + ' mode');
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
    $('#connection').textContent = 'Controller disconnected · reconnecting';
    $('#connection').className = 'footer-right';
    $('#trigger').disabled = true;
    if (!state) $('#scenario').textContent = 'Waiting for the local controller…';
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
    $('#manifest-caption').textContent = 'Sample ' + sample(selectedManifest.sample_index) +
      (selectedManifest.mode === 'mock' ? ' · Simulated raw outputs' : ' · Raw outputs');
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
