import { api, download, esc, icon, sample, time } from './ui.js';
import { mountTopology } from './topology.js';
import { mountConfigs } from './configs.js';

const $ = id => document.getElementById(id);
const steps = { idle:['deploy','Deploy'], synced:['setup','Setup'], configured:['preflight','Pre-flight'],
  ready:['start','Start acquisition'], arming_rx:['abort','Abort'], recording:['abort','Abort'],
  'stop-failed':['stop','Retry stop'] };
const readable = phase => phase.replaceAll('_',' ').replaceAll('-',' ');
const editable = phase => ['idle','synced','configured','ready'].includes(phase);
const json = (method,data) => ({ method, headers:{'Content-Type':'application/json'}, body:data === undefined ? undefined : JSON.stringify(data) });
const button = (action,label,disabled = false) => `<button data-action="${esc(action)}" ${disabled ? 'disabled' : ''}>${esc(label)}</button>`;

export function mountConsole(initial) {
  let state = initial, view = '', inflight = 0, accepted = 0, connected = true, noticeTimer, shown;
  let signature = JSON.stringify(initial);
  const operations = new Set();
  const nav = document.querySelector('nav');
  nav.innerHTML = '<a href="#console">Console</a><a href="#configs">Configs</a><a href="#runs">Run history</a>';
  document.querySelector('.mode').insertAdjacentHTML('beforebegin','<label class="profile-picker">Profile <select id="profile-select"></select></label>');
  $('console').innerHTML = `<div class="page-title"><div><h1>Acquisition console</h1><p id="context"></p></div>
    <span class="phase" id="phase"></span></div>
    <div class="control-strip"><div id="modes" class="segments"></div><div id="trigger-actions" class="actions"></div></div>
    <div id="warnings"></div><div class="workspace"><section id="wall" aria-label="Live device status"></section><aside class="rail">
    <section class="card"><div class="card-head"><h2>Latest analysis</h2></div><div id="analysis" class="rail-body"></div>
    <div class="rail-body" id="tag-form" hidden><label class="field">Operator note<input id="tag-note" maxlength="4096"></label><div id="tags" class="actions"></div></div></section>
    <details class="card topology-panel"><summary>XY topology</summary><div class="map"><canvas id="topology" aria-label="Device positions in metres"></canvas>
    <div class="zoom"><button id="zoom-out" aria-label="Zoom out">−</button><button id="zoom-in" aria-label="Zoom in">+</button>
    <button id="fit" aria-label="Fit to view">${icon('fit')}</button></div></div></details>
    <section class="card"><div class="card-head"><h2>Event log</h2><select class="compact" id="event-filter" aria-label="Event level">
    <option value="">All levels</option><option>error</option><option>warning</option><option>success</option><option>info</option></select></div><div id="events" class="events"></div></section>
    </aside></div>`;
  const draw = mountTopology($('topology'));
  const configs = mountConfigs($('plan'), notify, async () => refresh());

  function notify(message, error = true) {
    clearTimeout(noticeTimer); $('notice').textContent = message; $('notice').hidden = false;
    $('notice').className = error ? 'error' : 'success';
    noticeTimer = setTimeout(() => { $('notice').hidden = true; },9000);
  }
  function nodeCard(d,w) {
    const tx = d.role === 'tx', live = d.live ?? {}, count = live.packet_count ?? 0;
    const total = Math.round(w.duration_s*w.sample_rate_hz), buckets = live.timeline_buckets ?? [];
    const max = Math.max(w.sample_rate_hz/2,...buckets.map(b=>b.packets));
    const online = d.online === true ? 'Online' : d.online === false ? 'Offline' : 'Unverified';
    return `<article class="card node ${tx ? 'tx-node' : ''}"><div class="node-head"><span class="device-icon ${d.role}">${icon(d.role)}</span>
      <div><small>${d.role.toUpperCase()}</small><h2>${esc(d.id)}</h2></div><span class="status ${d.online === false ? 'error' : ''}"><i></i>${online}</span></div>
      <p class="nic">${esc(d.nic?.iface ?? (tx ? 'mon0' : 'wlan0'))} · ${d.nic ? 'CH '+esc(d.nic.channel)+' / '+esc(d.nic.width) : 'Awaiting NIC readback'}${tx && d.nic ? ' · '+esc(d.nic.tx_rate_hex) : ''}</p>
      <div class="node-number">${tx ? w.sample_rate_hz.toLocaleString() : Math.round(live.instantaneous_hz ?? 0).toLocaleString()} <small>Hz</small>${tx ? '<span> × '+w.duration_s+' s</span>' : ''}</div>
      <div class="packet-line"><span>${tx ? 'TX progress · estimated' : 'Packets received'}</span><b>${count.toLocaleString()} / ${total.toLocaleString()}</b></div>
      <progress value="${count}" max="${total}" aria-label="${tx?'Estimated TX progress':'RX packets'}"></progress>
      ${tx ? '' : `<div class="spark" aria-label="Packets in 500 millisecond buckets">${buckets.map(b=>`<i title="${b.packets} packets" style="height:${Math.max(4,100*b.packets/max)}%"></i>`).join('')}</div>`}
      ${live.stalled ? '<span class="badge invalid">RX stalled</span>' : ''}
      ${d.detail ? '<p class="node-detail">'+esc(d.detail)+'</p>' : ''}
      <div class="node-actions">${button('reset/'+d.id,'Reset NIC',!editable(state.phase))}${button('logs/'+d.id,'Logs')}</div></article>`;
  }
  function renderConsole() {
    const w = state.plan.wifi, locked = !editable(state.phase);
    $('context').textContent = [state.plan.scenario,state.plan.experiment_batch,state.plan.task].filter(Boolean).join(' / ');
    $('phase').textContent = readable(state.phase);
    const next = state.next_index, queue = state.retake_queue ?? [];
    $('modes').innerHTML = ['sequential','retake'].map((m,i)=>`<button data-action="mode/${m}" aria-pressed="${state.capture_mode===m}" ${locked?'disabled':''}>
      ${i ? '集中重采 (待重采: '+queue.length+')' : '顺采 #'+sample(state.capture_mode==='sequential'?next:state.next_sequential_index)}</button>`).join('') +
      (queue.length ? '<small>'+queue.map(i=>'#'+sample(i)).join(', ')+'</small>' : '');
    const step = steps[state.phase];
    $('trigger-actions').innerHTML = (state.phase === 'stop-failed' ? button('fallback','SSH cleanup') : '') +
      `<button class="primary ${step?.[0]==='abort' ? 'danger' : ''}" data-action="cmd/${step?.[0]}" ${(!connected || !step ||
        operations.has('cmd/'+step[0]) || (step[0]==='start' && next==null)) ? 'disabled' : ''}>${step?.[1] ?? readable(state.phase)}</button>`;
    const p = state.pending_prompt;
    $('warnings').innerHTML = (state.orphans.length ? `<section class="warning">Residual captures · ${state.orphans.map(o=>esc(o.device_id)).join(', ')} ${button('clear','Clear orphans',locked)}</section>` : '') +
      (p ? `<section class="warning"><b>#${sample(p.sample_index)} · ${p.nodes.map(esc).join(', ')}</b><p>${p.reasons.filter(r=>p.nodes.includes(r.node_id)).map(r=>esc(r.node_id)+' · '+esc(r.message)).join(' / ')}</p>
        ${button('recommended','重置故障节点 NIC',locked)} ${button('reset-all','重置全部 RX',locked)} ${button('dismiss','暂不重置')}</section>` : '');
    $('wall').innerHTML = state.devices.map(d=>nodeCard(d,w)).join('');
    const latest = state.history[0];
    $('analysis').innerHTML = latest ? `<span class="badge ${esc(latest.verdict)}">${esc(latest.verdict)}</span> <b>#${sample(latest.sample_index)}</b>
      <p>${esc(latest.summary)}</p>${(latest.reasons??[]).map(r=>'<small>'+esc(r.node_id)+' '+esc(r.message)+'</small>').join('')}` : 'Awaiting first capture';
    $('tag-form').hidden = !latest;
    if (latest) {
      if ($('tag-note').dataset.run !== latest.id) { $('tag-note').value = latest.note ?? ''; $('tag-note').dataset.run = latest.id; }
      $('tags').innerHTML = button('tag/'+latest.id+'/invalid','标为废片',locked)+button('tag/'+latest.id+'/valid','改为正常',locked);
    }
    const filter = $('event-filter').value;
    $('events').innerHTML = state.events.filter(e=>!filter || e.level===filter).map(e=>`<div class="event"><time>${time(e.at)}</time><i class="${esc(e.level)}"></i><div><span class="source">${esc(e.source)}</span>${esc(e.message)}</div></div>`).join('');
    draw(state);
  }
  function renderHistory() {
    $('runs').innerHTML = '<div class="page-title"><h1>Run history</h1></div><div class="card table-wrap"><table><thead><tr><th>Sample</th><th>Batch / Task</th><th>Attempt</th><th>Verdict</th><th>RX yields</th><th>Operator note</th><th>Actions</th></tr></thead><tbody>' +
      state.history.map(r=>`<tr><td>#${sample(r.sample_index)}</td><td>${esc(r.batch)} / ${esc(r.task)}</td><td>${r.attempt ?? 1}</td>
      <td><span class="badge ${esc(r.verdict)}">${esc(r.verdict)}</span></td><td>${esc(r.summary)}</td><td>${esc(r.note)}</td>
      <td>${button('tag/'+r.id+'/'+(r.verdict==='invalid'?'valid':'invalid'),r.verdict==='invalid'?'Mark valid':'Mark invalid',!editable(state.phase))}
      ${button('manifest/'+r.id,'Manifest')}</td></tr>`).join('') + '</tbody></table>'+(state.history.length?'':'<p class="empty-line">No completed runs.</p>')+'</div>';
  }
  function render() {
    const page = location.hash.slice(1), previous = view;
    view = ['configs','runs'].includes(page) ? page : 'console';
    for (const [id,page] of [['console','console'],['plan','configs'],['runs','runs']]) $(id).hidden = view !== page;
    for (const a of nav.querySelectorAll('a')) {
      if (a.hash==='#'+view) a.setAttribute('aria-current','page'); else a.removeAttribute('aria-current');
    }
    const picker = $('profile-select');
    if (JSON.stringify(state.profiles)!==picker.dataset.list) {
      picker.innerHTML = state.profiles.map(id=>'<option>'+esc(id)+'</option>').join(''); picker.dataset.list=JSON.stringify(state.profiles);
    }
    picker.value=state.selected_profile; picker.disabled=!editable(state.phase);
    document.querySelector('.mode').textContent=state.mode==='real'?'Real':'Demo';
    if (view==='console') renderConsole();
    if (view==='runs') renderHistory();
    if (view==='configs' && (view!==previous || configs.revision!==state.revision)) configs.show(state);
  }
  async function refresh() {
    const id = ++inflight;
    try {
      const next = await api('state');
      if (id<accepted) return;
      if (!next.selected_profile) { location.reload(); return; }
      const nextSignature = JSON.stringify(next);
      const changed = !connected || signature !== nextSignature;
      signature = nextSignature;
      accepted=id; state=next; connected=true;
      $('connection').textContent='Controller connected';
      if (changed) render();
    } catch(e) { connected=false; $('connection').textContent='Controller disconnected'; if(view==='console') renderConsole(); }
  }
  function modal(title,data) {
    shown=data; $('manifest').querySelector('h2').textContent=title; $('manifest-caption').textContent='';
    $('manifest-json').textContent=JSON.stringify(data,null,2); $('manifest').showModal();
  }
  async function perform(action) {
    if (operations.has(action)) return;
    operations.add(action);
    const [op,id,value] = action.split('/');
    if (op==='cmd' && view==='console') renderConsole();
    try {
      if (op==='cmd') await api('commands/'+id,json('POST'));
      if (op==='fallback') await api('commands/stop',json('POST',{ssh_fallback:true}));
      if (op==='mode') await api('capture-mode',json('POST',{mode:id}));
      if (op==='reset') await api('devices/'+id+'/reset-nic',json('POST'));
      if (op==='logs') modal(id+' · recent logs',await api('devices/'+id+'/logs?lines=200'));
      if (op==='manifest') modal('Sample manifest',await api('runs/'+id));
      if (op==='tag') {
        const note = view==='console' ? $('tag-note').value : state.history.find(r=>r.id===id)?.note;
        await api('runs/'+id+'/tag',json('PATCH',{verdict:value,note}));
      }
      if (op==='select') await api('profiles/'+id+'/select',json('POST'));
      const dest = { clear:'orphans/clear', recommended:'devices/reset-recommended', 'reset-all':'devices/reset-all-rx', dismiss:'prompt/dismiss' }[op];
      if(dest) await api(dest,json('POST'));
    } catch(e) { notify(e.message); }
    finally { operations.delete(action); await refresh(); if (op==='cmd' && view==='console') renderConsole(); }
  }
  document.addEventListener('click',e=>{const a=e.target.closest('[data-action]'); if(a) perform(a.dataset.action);});
  $('profile-select').onchange=e=>perform('select/'+e.target.value);
  $('event-filter').onchange=renderConsole;
  $('close-dialog').onclick=()=>$('manifest').close();
  $('download-manifest').onclick=()=>download((shown.id ?? 'device-log')+'.json',shown);
  window.onhashchange=render;
  render();
  async function poll() { await refresh(); setTimeout(poll,500); }
  poll();
}
