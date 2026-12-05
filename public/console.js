import { api, download, esc, icon, sample, time } from './ui.js';
import { mountTopology } from './topology.js';
import { exportExperiment, mountConfigs } from './configs.js';

const $ = id => document.getElementById(id);
const phases = { idle:'待部署', synced:'已同步', configured:'网卡就绪', ready:'待机就绪', deploying:'正在部署',
  configuring:'正在配置网卡', checking:'正在自检', arming_rx:'正在备采', recording:'采集中', finishing:'收尾校验中',
  'stop-failed':'停机未确认', resetting:'正在重置网卡', clearing:'正在清理残留' };
const steps = [['deploy','部署 Agent'],['setup','配置网卡'],['preflight','采前自检'],['start','开始采集']];
const editable = phase => ['idle','synced','configured','ready'].includes(phase);
const num = n => Number.isFinite(n) ? n.toLocaleString('zh-CN',{maximumFractionDigits:1}) : '—';
const percent = ratio => Number.isFinite(ratio) ? num(ratio*100)+'%' : '—';
const key = encodeURIComponent;
const send = (path,method='POST',data) => api(path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
const button = (action,label,disabled=false,cls='') => `<button class="${cls}" data-action="${esc(action)}" ${disabled?'disabled':''}>${esc(label)}</button>`;
const reasons = { integrity:'DAT 不完整或 SHA-256 校验失败', aborted_by_user:'操作者中止采集', tx_incomplete:'TX 未完成发送',
  rx_stall:'TX 发送期间 RX 断流', low_packet_yield:'收包率低于阈值', rx_imbalance:'收包数偏离 RX 中位数' };
const reasonList = rows => (rows ?? []).map(r => `<small>${esc(r.node_id)} ${esc(reasons[r.code] ?? r.message)}</small>`).join('');
function eventMessage(message) {
  const actions={deploy:'部署 Agent',setup:'配置网卡',configure:'配置网卡',preflight:'采前自检',Finish:'收尾校验','Reset NIC':'重置网卡'};
  return message.replace(/^(deploy|setup|configure|preflight|Finish|Reset NIC) acknowledged\.$/,(_,a)=>actions[a]+'完成')
    .replace(/^All RX streams ready\. TX started for sample (\d+)$/,(_,i)=>'全部 RX 已就绪，TX 开始发送 #'+sample(i))
    .replace(/^Sample (\d+) · (invalid|valid) · /,(_,i,v)=>'#'+sample(i)+' · '+(v==='valid'?'正常':'废片')+' · ')
    .replace(/^Selected profile /,'当前方案已切换至 ')
    .replace('No new frames during TX','TX 发送期间 RX 断流')
    .replace('TX completion timed out','等待 TX 完成超时')
    .replace('Arming cancelled. Sample index released.','备采已取消，样本序号已释放')
    .replace(/^Device registry initialized in (mock|real) mode\.$/,(_,m)=>(m==='real'?'实机':'演示')+'设备已初始化')
    .replace(/^(WiFi transmitter|Intel 5300 receiver|Trajectory node) registered\.$/,(_,d)=>({'WiFi transmitter':'WiFi 发射机','Intel 5300 receiver':'Intel 5300 接收机','Trajectory node':'轨迹节点'})[d]+'已登记');
}
const verdict = r => `<span class="badge ${esc(r.verdict)}">${({valid:'正常',invalid:'废片'})[r.verdict] ?? '未分析'}</span>${r.manual_overridden?' <span class="badge neutral">人工覆写</span>':''}`;
const yields = rows => (rows ?? []).map(r => `<div class="yield-line"><b>${esc(r.rx_alias.toUpperCase())}</b> <span>${num(r.packet_count)} / ${num(r.expected_count)}</span> <strong>${percent(r.yield_ratio)}</strong></div>`).join('');
const kpi = (label,value,detail='',attrs='') => `<article class="metric" ${attrs}><div class="metric-label">${label}</div><strong>${value}</strong>${detail}</article>`;

// Static assets can be reloaded while a Phase 2 controller is still serving its older snapshot.
function displayState(s) {
  if (s.batch_progress) return s;
  const p=s.plan, [first,last]=p.index_range, total=last-first+1, latest=new Map();
  const tag=batch=>/^\d{4}-\d{2}-\d{2}$/.test(batch)?batch.slice(2).replaceAll('-',''):batch;
  const history=s.history.map(r=>({...r,sample_key:tag(r.batch)+'_'+sample(r.sample_index)}));
  for(const r of history) if(r.batch===p.experiment_batch && r.task===p.task && r.sample_index>=first &&
    r.sample_index<=last && !latest.has(r.sample_index)) latest.set(r.sample_index,r.verdict);
  const next=s.active?.sample_index ?? s.next_index, valid=[...latest.values()].filter(v=>v==='valid').length;
  return {...s, history, batch_tag:tag(p.experiment_batch), sample_key_preview:next==null?null:tag(p.experiment_batch)+'_'+sample(next),
    devices:s.devices.map((d,i)=>({...d,rx_alias:d.role==='tx'?'tx':p.wifi.rx_aliases?.[d.id] ?? 'rx'+i})),
    batch_progress:{total,completed:latest.size,valid,invalid:latest.size-valid,remaining:total-latest.size}};
}

export function mountConsole(initial) {
  let state=displayState(initial), view='', signature='', request=0, accepted=0, connected=true, noticeTimer, shown;
  const pending = new Set();
  const nav = document.querySelector('nav');
  nav.innerHTML='<a href="#console">采集控制台</a><a href="#configs">配置管理</a><a href="#runs">采集历史</a>';
  $('plan').id='configs';
  document.querySelector('.mode').insertAdjacentHTML('beforebegin','<label class="profile-picker">方案 <select id="profile-select"></select></label>');
  $('console').innerHTML=`<div class="page-title"><div><div class="section-label">采集控制台</div><h1 id="profile-name"></h1><p id="context"></p></div><span class="phase" id="phase"></span></div>
    <div id="kpi" class="metrics"></div><div class="control-strip card workflow"><div id="modes" class="segments"></div><div id="trigger-actions" class="actions"></div></div>
    <div id="warnings"></div><div class="workspace"><section><div class="wall-title"><h2>实时状态墙</h2><span class="counter" id="wall-count"></span></div><div id="wall"></div></section><aside class="rail">
    <section class="card"><div class="card-head"><h2>最新样本分析与打标</h2></div><div id="analysis" class="rail-body"></div>
    <div class="rail-body" id="tag-form" hidden><label class="field">样本备注<input id="tag-note" maxlength="4096" placeholder="输入备注，按 Enter 保存"></label><div id="tags" class="actions"></div></div></section>
    <details class="card topology-panel" id="topology-panel"><summary>场景与设备 XY 拓扑</summary><div class="map"><canvas id="topology" role="img" aria-label="场景墙体、禁入区域与设备 XY 坐标（米）"></canvas>
    <div class="zoom"><button id="zoom-out" aria-label="缩小">−</button><button id="zoom-in" aria-label="放大">+</button><button id="fit">自适应</button></div></div><p id="map-legend"></p></details>
    <section class="card"><div class="card-head"><h2>事件日志</h2><select class="compact" id="event-filter" aria-label="事件级别"><option value="">全部级别</option><option value="error">错误</option><option value="warning">警告</option><option value="success">成功</option><option value="info">信息</option></select></div><div id="events" class="events"></div></section></aside></div>`;
  $('runs').innerHTML=`<div class="page-title"><h1>采集历史</h1>${button('export','导出 SensingData 实验 JSON')}</div><div class="metrics" id="run-kpi"></div>
    <section class="card"><div class="card-head"><h2>样本记录</h2><div class="history-filters"><select id="verdict-filter" aria-label="判定筛选"><option value="">全部</option><option value="valid">仅正常</option><option value="invalid">仅废片</option></select>
    <input id="run-search" type="search" aria-label="搜索记录" placeholder="搜索样本编号或备注"></div></div><div class="table-wrap"><table><thead><tr>
    ${['样本编号','批次 / 任务','尝试','判定','RX 收包率','备注','操作'].map(s=>'<th>'+s+'</th>').join('')}</tr></thead><tbody id="run-rows"></tbody></table></div><p id="history-empty" class="empty-line"></p></section>`;
  const draw = mountTopology($('topology'));
  const configs = mountConfigs($('configs'),notify,refresh,Boolean(initial.batch_progress));
  function notify(message,error=true) {
    clearTimeout(noticeTimer); $('notice').textContent=message; $('notice').hidden=false;
    $('notice').className=error?'error':'success'; noticeTimer=setTimeout(()=>$('notice').hidden=true,8000);
  }
  function nodeCard(d) {
    const w=state.plan.wifi, tx=d.role==='tx', n=d.nic, live=d.live, last=d.last_sample;
    const target=Math.round(w.duration_s*w.sample_rate_hz), total=state.active||tx?target:last?.expected_count ?? target;
    const count=state.active || tx ? live.packet_count ?? 0 : last?.packet_count;
    const sent=state.devices[0].live.packet_count;
    const ratio=state.active ? (sent>0 ? count/sent : null) : last?.yield_ratio;
    const buckets=live.timeline_buckets ?? [], max=Math.max(w.sample_rate_hz/2,...buckets.map(b=>b.packets));
    const online=d.online===true?'在线':d.online===false?'离线':'待确认';
    const nic=n ? [n.iface,'CH '+n.channel,n.frequency_mhz && n.frequency_mhz+' MHz',n.width,tx && n.tx_rate_hex].filter(Boolean).join(' · ') : '等待网卡读回';
    return `<article class="card node ${tx?'tx-node':'rx-node'}"><div class="node-head"><span class="device-icon ${d.role}">${icon(d.role)}</span><div><h2>${esc(d.rx_alias.toUpperCase())} <span>· ${esc(d.id)}</span></h2><small>${esc(d.label)} · ${esc(d.ip)}</small></div><span class="status ${d.online===null?'neutral':d.online===false?'error':''}"><i></i>${online}</span></div>
    <p class="nic">${esc(nic)}</p><div class="node-readout"><div class="node-number">${num(tx?w.sample_rate_hz:live.instantaneous_hz ?? 0)} <small>Hz</small>${tx?'<span> × '+num(w.duration_s)+' s</span>':''}</div>
    ${tx?'':'<span class="badge '+(ratio==null?'neutral':ratio>=.95?'valid':'invalid')+'">收包率 '+percent(ratio)+'</span>'}</div>
    ${tx?'<p class="timing-line">'+num(target)+' 包 · '+num(Math.round(1e6/w.sample_rate_hz))+' µs</p>':''}
    <div class="packet-line"><span>${tx?'预计发送进度':state.active?'实时收包':last?'最近样本 #'+sample(last.sample_index):'累计收包'}</span><b>${num(count)} / ${num(total)}</b></div>
    <progress value="${count ?? 0}" max="${total}" aria-label="${tx?'预计发送进度':'收包进度'}"></progress>
    ${tx?'':`<div class="spark" aria-label="500 ms 收包时间桶">${buckets.map(b=>`<i title="${num(b.packets)} 包" style="height:${Math.max(3,100*b.packets/max)}%"></i>`).join('')}</div><small class="spark-caption">500 ms / 桶</small>`}
    ${live.stalled?'<span class="badge invalid">RX 断流</span>':''}${d.detail?'<p class="node-detail">'+esc(d.detail)+'</p>':''}
    <div class="node-actions">${button('reset/'+d.id,'重置网卡',!editable(state.phase))}${button('logs/'+d.id,'节点日志')}</div></article>`;
  }
  function renderConsole() {
    const p=state.plan,w=p.wifi,phase=state.phase,locked=!editable(phase),next=state.next_index,queue=state.retake_queue;
    const latest=state.history.find(r=>r.batch===p.experiment_batch && r.task===p.task), progress=state.batch_progress;
    $('profile-name').textContent=p.profile_id;
    $('context').textContent=[p.description,p.scenario,state.batch_tag,p.task].filter(Boolean).join(' · ');
    $('phase').textContent=phases[phase] ?? phase;
    $('phase').dataset.phase=phase;
    $('kpi').innerHTML=kpi('当前/下一帧编号','#'+sample(state.active?.sample_index ?? next),'<small>'+esc(state.sample_key_preview ?? '范围内无待采样本')+'</small>')+
      kpi('批次有效进度',num(progress.valid)+' / '+num(progress.total)+' <small>正常</small>',`<progress aria-label="正常样本进度" value="${progress.valid}" max="${progress.total}"></progress>`)+
      kpi('待重采队列',queue.length,button('mode/retake','集中重采 →',locked,'link-button'),queue.length?'data-alert="true"':'')+
      kpi('射频参数','CH '+w.channel+' · '+esc(w.bandwidth),'<small>'+num(w.sample_rate_hz)+' Hz × '+num(w.duration_s)+' s</small>');
    $('modes').innerHTML=['sequential','retake'].map((m,i)=>`<button data-action="mode/${m}" aria-pressed="${state.capture_mode===m}" ${locked?'disabled':''}>${i?'集中重采 (待重采: '+queue.length+')':'顺采 #'+sample(state.next_sequential_index)}</button>`).join('')+
      queue.map(i=>button('queue/'+i,'#'+sample(i),locked,'queue-pill')).join('');
    const nextStep={idle:'deploy',synced:'setup',configured:'preflight',ready:'start'}[phase];
    if (phase==='stop-failed') $('trigger-actions').innerHTML=button('cmd/stop','重试停止',pending.has('cmd/stop'),'primary')+button('fallback','SSH 强制清理',pending.has('fallback'),'danger');
    else if (state.active) $('trigger-actions').innerHTML=button('cmd/abort',phase==='finishing'?phases.finishing:'紧急中止',phase==='finishing'||pending.has('cmd/abort'),'danger');
    else $('trigger-actions').innerHTML=steps.map(([cmd,label],i)=>button('cmd/'+cmd,(i+1)+'. '+label,
      !connected || locked || pending.size>0 || state.orphans.length>0 || (i===2 && !['configured','ready'].includes(phase)) || (i===3 && (phase!=='ready'||next==null)),cmd===nextStep?'primary':'')).join('');
    const prompt=state.pending_prompt;
    $('warnings').innerHTML=(state.orphans.length?`<section class="warning">检测到残留采集进程 · ${state.orphans.map(o=>esc(o.device_id)).join('、')} ${button('clear','一键清理残留',locked)}</section>`:'')+
      (prompt?`<section class="warning"><b>#${sample(prompt.sample_index)} · 建议重置网卡</b>${reasonList(prompt.reasons)}<div class="actions">${button('recommended','重置故障节点网卡',locked)}${button('reset-all','重置全部 RX',locked)}${button('dismiss','暂不重置')}</div></section>`:'');
    $('wall-count').textContent='1 TX + '+w.rx_nodes.length+' RX';
    $('wall').innerHTML=state.devices.map(nodeCard).join('');
    $('analysis').innerHTML=latest?`<b class="mono">${esc(latest.sample_key)} / #${sample(latest.sample_index)}</b> <span class="badge neutral">第 ${latest.attempt ?? 1} 次</span><p>${verdict(latest)}</p>${yields(latest.rx_yields)}${reasonList(latest.reasons)}`:'本批次尚无已采样本';
    $('tag-form').hidden=!latest;
    if (latest) {
      if ($('tag-note').dataset.run!==latest.id || document.activeElement!==$('tag-note') && $('tag-note').dataset.saved!==(latest.note ?? '')) {
        $('tag-note').value=latest.note ?? ''; $('tag-note').dataset.saved=latest.note ?? ''; $('tag-note').dataset.run=latest.id;
      }
      $('tags').innerHTML=button('tag/'+latest.id+'/invalid','标为废片',locked)+button('tag/'+latest.id+'/valid','改为正常',locked)+button('manifest/'+latest.id,'查看 Manifest');
    }
    const filter=$('event-filter').value;
    $('events').innerHTML=state.events.filter(e=>!filter||e.level===filter).map(e=>`<div class="event"><time>${time(e.at)}</time><i class="${esc(e.level)}"></i><div><span class="source">${esc(({control:'控制',analysis:'分析',system:'系统'})[e.source] ?? e.source)}</span>${esc(eventMessage(e.message))}</div></div>`).join('')||'<p class="empty-line">暂无匹配事件</p>';
    $('map-legend').textContent=[p.scenario,...state.devices.map(d=>d.rx_alias.toUpperCase()+' ('+d.id+')')].filter(Boolean).join(' · ');
    draw(state);
  }
  function renderHistory() {
    const all=state.history, search=$('run-search').value.trim().toLowerCase(), filter=$('verdict-filter').value;
    $('run-kpi').innerHTML=[['已采次数',all.length],['正常数',all.filter(r=>r.verdict==='valid').length],['废片数',all.filter(r=>r.verdict==='invalid').length],['待重采队列数',state.retake_queue.length]].map(([l,v])=>kpi(l,v)).join('');
    const rows=all.filter(r=>(!filter||r.verdict===filter) && [r.sample_key,'#'+sample(r.sample_index),r.sample_index,r.note].some(v=>String(v ?? '').toLowerCase().includes(search)));
    $('run-rows').innerHTML=rows.map(r=>`<tr><td><b>${esc(r.sample_key)}</b><small>#${sample(r.sample_index)}</small></td><td>${esc(r.batch)}<small>${esc(r.task)}</small></td><td>#${r.attempt ?? 1}</td><td>${verdict(r)}</td><td>${yields(r.rx_yields)}</td><td>${esc(r.note)}</td><td><div class="row-actions">${button('tag/'+r.id+'/'+(r.verdict==='invalid'?'valid':'invalid'),r.verdict==='invalid'?'改为正常':'标为废片',!editable(state.phase))}${button('manifest/'+r.id,'Manifest')}</div></td></tr>`).join('');
    $('history-empty').hidden=!!rows.length; $('history-empty').textContent=all.length?'没有匹配的样本':'尚无采集记录';
  }
  function render() {
    const previous=view; view=['configs','runs'].includes(location.hash.slice(1))?location.hash.slice(1):'console';
    for (const id of ['console','configs','runs']) $(id).hidden=view!==id;
    for (const a of nav.querySelectorAll('a')) {
      if (a.hash==='#'+view) { a.setAttribute('aria-current','page'); document.title=a.textContent+' · WiMap Acquire'; }
      else a.removeAttribute('aria-current');
    }
    const picker=$('profile-select');
    if (picker.dataset.list!==JSON.stringify(state.profiles)) {
      picker.replaceChildren(...state.profiles.map(id=>new Option(id,id))); picker.dataset.list=JSON.stringify(state.profiles);
    }
    picker.value=state.selected_profile; picker.disabled=!editable(state.phase);
    document.querySelector('.mode').textContent=state.mode==='real'?'实机模式':'演示模式';
    if(view==='console') renderConsole();
    if(view==='runs') renderHistory();
    if(view==='configs' && (view!==previous || configs.revision!==state.revision)) configs.show(state);
    configs.setEditable(editable(state.phase));
  }
  async function refresh() {
    const id=++request;
    try {
      const next=await api('state');
      if (id<accepted) return;
      if (!next.selected_profile) { location.reload(); return; }
      const s=JSON.stringify(next), changed=!connected||s!==signature;
      accepted=id; state=displayState(next); connected=true; signature=s;
      $('connection').textContent='控制器已连接';
      if(changed) render();
    } catch(e) { if(id<accepted)return; connected=false; $('connection').textContent='控制器连接中断'; if(view==='console')renderConsole(); }
  }
  function modal(title,data) {
    shown=data; $('manifest').querySelector('h2').textContent=title; $('manifest-caption').textContent='';
    $('manifest-json').textContent=JSON.stringify(data,null,2); $('manifest').showModal();
  }
  async function perform(action) {
    if(pending.has(action))return;
    pending.add(action);
    const [op,id,value]=action.split('/');
    if(op==='cmd' && view==='console')renderConsole();
    try {
      if(op==='cmd') await send('commands/'+id);
      if(op==='fallback' && confirm('通过 SSH 强制停止未确认的采集进程？')) await send('commands/stop','POST',{ssh_fallback:true});
      if(op==='mode'||op==='queue') await send('capture-mode','POST',op==='queue'?{mode:'retake',sample_index:Number(id)}:{mode:id});
      if(op==='reset') await send('devices/'+key(id)+'/reset-nic');
      if(op==='logs') modal(id+' · 节点日志',await api('devices/'+key(id)+'/logs?lines=200'));
      if(op==='manifest') modal('样本 Manifest',await api('runs/'+key(id)));
      if(op==='tag') await send('runs/'+key(id)+'/tag','PATCH',{verdict:value,note:view==='console'?$('tag-note').value:state.history.find(r=>r.id===id)?.note});
      if(op==='select') await send('profiles/'+key(id)+'/select');
      if(op==='export') await exportExperiment(state.plan);
      const dest={clear:'orphans/clear',recommended:'devices/reset-recommended','reset-all':'devices/reset-all-rx',dismiss:'prompt/dismiss'}[op];
      if(dest) await send(dest);
    } catch(e) { notify(e.message); }
    finally { pending.delete(action); await refresh(); if(view==='console') renderConsole(); }
  }
  document.addEventListener('click',e=>{const el=e.target.closest('[data-action]'); if(el)perform(el.dataset.action);});
  $('tag-note').onkeydown=e=>{
    if(e.key==='Enter' && !e.isComposing && editable(state.phase)) {
      const r=state.history.find(r=>r.id===e.target.dataset.run);
      if(r?.verdict) perform('tag/'+r.id+'/'+r.verdict);
    }
  };
  $('profile-select').onchange=e=>perform('select/'+e.target.value);
  $('event-filter').onchange=renderConsole; $('verdict-filter').onchange=renderHistory; $('run-search').oninput=renderHistory;
  $('close-dialog').onclick=()=>$('manifest').close();
  $('download-manifest').onclick=()=>download((shown.sample_key ?? shown.id ?? 'device-log')+'.json',shown);
  window.onhashchange=render; render();
  async function poll() { await refresh(); setTimeout(poll,500); }
  poll();
}
