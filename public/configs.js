import { api, download, esc, confirmModal, promptModal } from './ui.js';

const pretty = value => JSON.stringify(value,null,2);
const send = (path,method,body) => api(path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
function today() {
  const d=new Date();
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
}
function nextId(batch,profiles) {
  const prefix=batch.replaceAll('-','').slice(2)+'_';
  const ids=profiles.map(p=>p.profile_id).filter(id=>id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length)));
  return prefix+String(Math.max(0,...ids.map(id=>Number(id.slice(prefix.length))))+1).padStart(3,'0');
}
export async function exportExperiment(profile) {
  if (!profile) return;
  let draft=profile;
  if(!/^(\d{4}-\d{2}-\d{2}|\d{8}|\d{6})$/.test(profile.experiment_batch)) {
    const date=await promptModal('导出 SensingData JSON','该方案使用自定义批次名，请指定导出的实验日期（YYYY-MM-DD）',today(),'date');
    if(date===null)return;
    draft={...profile,experiment_batch:date};
  }
  const descriptor=await send('experiments/export','POST',draft);
  const tag=descriptor.experiment_batch.replaceAll('-','').slice(2);
  const name=new RegExp('^'+tag+'_\\d{3,}$').test(draft.profile_id) ? draft.profile_id : tag+'_001';
  download(name+'.json',descriptor);
}
function freshProfile(fleet,profiles) {
  const tx=fleet.devices.find(d=>d.capabilities.includes('wifi5300_tx'));
  const rx=fleet.devices.filter(d=>d.id!==tx?.id && d.capabilities.includes('wifi5300_rx'));
  if(!tx || !rx.length)throw Error('请先在设备资产中配置至少一个 TX 和一个 RX');
  const batch=today();
  return {schema_version:1,profile_id:nextId(batch,profiles),experiment_batch:batch,mode:'real',task:'tracking',
    modal:['wifi'],index_range:[1,60],scenario:'default_13x13',wifi:{tx_node:tx.id,rx_nodes:rx.map(d=>d.id),
      rx_aliases:Object.fromEntries(rx.map((d,i)=>[d.id,'rx'+(i+1)])),tx_position:tx.position,
      rx_positions:Object.fromEntries(rx.flatMap((d,i)=>d.position?[['rx'+(i+1),d.position]]:[])),
      channel:64,bandwidth:'HT20',sample_rate_hz:1000,duration_s:10,tx_rate_hex:'0x4101',packet_length:100,
      inject_mode:1,pre_roll_ms:200,post_roll_ms:300},
    analysis:{stall_zero_seconds:2.5,min_packet_yield_ratio:.95,max_rx_imbalance_ratio:.35,min_antenna_snr_db:15}};
}
function writePath(draft,path,value) {
  let obj=draft;
  for(let i=0;i<path.length-1;i++) {
    const k=path[i];
    obj[k] ??= typeof path[i+1]==='number'?[]:{};
    obj=obj[k];
  }
  const k=path.at(-1);
  if(value===undefined)delete obj[k]; else obj[k]=value;
}
function compactPositions(text) {
  const [count,...rows]=text.trim().split(/[;；]/).map(v=>v.trim());
  if(!/^[1-9]\d*$/.test(count)||Number(count)!==rows.length)throw Error('首项 N 必须与坐标组数一致');
  return rows.map(row=>{
    const xyz=row.split(/[,，]/).map(v=>v.trim());
    if(xyz.length!==3||xyz.some(v=>v===''||!Number.isFinite(Number(v))))throw Error('每组坐标需要三个有限数值');
    return xyz.map(Number);
  });
}
export function mountConfigs(container,notify,refresh,hasScenarios=true) {
  let tab='profile', selected, active, profiles=[], fleet, scenarios=[], request=0, revision=-1, editable=true;
  const drafts={profile:'',fleet:''};
  const el=id=>container.querySelector('#'+id);
  const read=()=>el('config-json')?.value ? JSON.parse(el('config-json').value) : null;
  function setEditable(value) {
    editable=value;
    for(const b of container.querySelectorAll('[data-mutate]')) b.disabled=!editable || b.dataset.unavailable==='true';
  }
  async function show(state) {
    if(revision===state.revision && active===state.selected_profile && container.childElementCount)return;
    active=state.selected_profile; revision=state.revision;
    const ticket=++request;
    try {
      const result=await Promise.all([api('profiles'),api('fleet'),hasScenarios ? api('scenarios') : []]);
      if(ticket!==request)return;
      [profiles,fleet,scenarios]=result;
      selected=active; drafts.profile=pretty(profiles.find(p=>p.profile_id===selected)) ?? ''; drafts.fleet=pretty(fleet); render();
    } catch(e){revision=-1;notify(e.message);}
  }
  function fields(draft) {
    el('fields').innerHTML=tab==='profile' ? draft ? profileForm(draft,fleet,scenarios) :
      '<section class="card empty-state"><h2>当前暂无采集方案</h2><p>当前暂无采集方案，请点击「按今日新建 (YYMMDD_NNN)」或「导入 JSON」创建方案。</p></section>' : fleetForm(draft);
  }
  function update(draft,rebuild=true) {
    drafts[tab]=pretty(draft); el('config-json').value=drafts[tab];
    if(rebuild)fields(draft);
    if(el('timing'))el('timing').textContent=timingPreview(draft.wifi);
    if(tab==='fleet') (draft.devices ?? []).forEach((d,i)=>{
      const out=container.querySelector('[data-user="'+i+'"]'); if(out)out.textContent=usernamePreview(d,draft.defaults);
    });
    el('json-status').textContent='JSON 已同步';
  }
  function render() {
    const profile=tab==='profile', known=profiles.some(p=>p.profile_id===selected), hasDraft=!!drafts[tab];
    container.innerHTML=`<div class="page-title"><h1>配置管理</h1><div class="segments"><button id="profile-tab" aria-pressed="${profile}">采集方案 (Profile)</button><button id="fleet-tab" aria-pressed="${!profile}">设备资产 (Fleet)</button></div></div>
      <div class="card config-toolbar">${profile?`<label class="field">编辑方案<select id="editing">${profiles.map(p=>'<option>'+esc(p.profile_id)+'</option>').join('')}${known?'':'<option value="">'+(hasDraft?'未保存草稿':'暂无方案')+'</option>'}</select></label>
      <button data-edit="select" data-mutate data-unavailable="${!known||selected===active}">设为当前方案</button><button data-edit="new">按今日新建 (YYMMDD_NNN)</button><button data-edit="copy" ${hasDraft?'':'disabled'}>复制当前方案</button><button data-edit="delete" data-mutate data-unavailable="${!known}">删除方案</button>`:''}
      <button data-edit="import">导入 JSON</button><button data-edit="export" ${hasDraft?'':'disabled'}>${profile?'导出 Profile':'导出 Fleet'}</button>${profile?'<button data-edit="descriptor" '+(hasDraft?'':'disabled')+'>导出 SensingData JSON</button>':''}<button data-edit="save" class="primary" data-mutate data-unavailable="${!hasDraft}">保存</button></div>
      <div class="editor-grid"><div id="fields" class="form-sections"></div><section class="card json-card"><div class="card-head"><h2>${profile?'Profile':'Fleet'} JSON</h2><small id="json-status">JSON 已同步</small></div><textarea id="config-json" spellcheck="false" aria-label="配置 JSON"></textarea></section></div>
      <input id="config-file" type="file" accept=".json,application/json" hidden><input id="scene-file" type="file" accept=".json,application/json" hidden>`;
    if(profile)el('editing').value=selected ?? '';
    const source=el('config-json');
    source.value=drafts[tab];
    source.disabled=!hasDraft;
    try { fields(read()); } catch { el('json-status').textContent='请检查 JSON'; }
    source.oninput=()=>{
      drafts[tab]=source.value;
      try{fields(read());el('json-status').textContent='JSON 已同步';}
      catch{el('json-status').textContent='请检查 JSON 语法与字段';}
    };
    el('profile-tab').onclick=()=>{tab='profile';render();};
    el('fleet-tab').onclick=()=>{tab='fleet';render();};
    if(profile)el('editing').onchange=e=>{selected=e.target.value;drafts.profile=pretty(profiles.find(p=>p.profile_id===selected));render();};
    el('fields').oninput=editField;
    el('config-file').onchange=e=>readFile(e,false);
    el('scene-file').onchange=e=>readFile(e,true);
    setEditable(editable);
  }
  function readRxRows(w) {
    const nodes=[],aliases=[],positions=[];
    for(const row of container.querySelectorAll('[data-rx-row]')) {
      const rx=k=>row.querySelector('[data-rx="'+k+'"]').value;
      const alias=rx('alias'), id=rx('device'), coords=[0,1,2].map(i=>rx(i));
      nodes.push(id);aliases.push([id,alias]);
      if(coords.some(v=>v!=='')) positions.push([alias,coords.map(v=>v===''?null:Number(v))]);
    }
    w.rx_nodes=nodes;w.rx_aliases=Object.fromEntries(aliases);w.rx_positions=Object.fromEntries(positions);
  }
  function editField(e) {
    const input=e.target;
    try {
      const draft=read();
      if(input.dataset.path) {
        const path=JSON.parse(input.dataset.path), k=path.at(-1);
        let value=input.type==='number' ? (input.value===''?null:input.valueAsNumber) : input.value;
        if(k==='tags')value=value.split(/[,，]/).map(v=>v.trim()).filter(Boolean);
        if(['username','password'].includes(k) && path[0]==='devices' && value==='')value=undefined;
        writePath(draft,path,value);
        if(typeof k==='number' && ['position','tx_position'].includes(path.at(-2))) {
          const parent=path.slice(0,-1), pos=parent.reduce((v,k)=>v?.[k],draft);
          if(pos?.every(v=>v==null))writePath(draft,parent,undefined);
        }
        update(draft,k==='tx_node');
      } else if(input.dataset.rx!==undefined) {
        readRxRows(draft.wifi);update(draft,input.dataset.rx==='device');
      } else if(input.dataset.modal) {
        const m=input.dataset.modal, selected=new Set(draft.modal);
        if(input.checked){selected.add(m);draft[m] ??= structuredClone(modalityDefaults[m]);}else{selected.delete(m);delete draft[m];}
        draft.modal=['wifi','mmv','robot','acoustic'].filter(k=>selected.has(k));update(draft);
      } else if(input.dataset.cap) {
        const device=draft.devices[Number(input.dataset.device)], cap=input.dataset.cap;
        device.capabilities=[...new Set([...(device.capabilities??[]).filter(k=>k!==cap),...(input.checked?[cap]:[])])];
        update(draft,false);
      }
    } catch(err){notify(err.message);}
  }
  async function readFile(e,scene) {
    const f=e.target.files[0];e.target.value='';if(!f)return;
    try {
      if(f.size>262144)throw Error('文件超过 256 KiB');
      const data=JSON.parse((await f.text()).replace(/^\uFEFF/,'')), name=f.name.replace(/\.json$/i,'');
      if(scene) {
        if(!editable)throw Error('请等待采集结束');
        const draft=read();data.name ??= name;
        const exists=scenarios.some(s=>s.name===data.name);
        if(exists && !await confirmModal('更新场景','更新已有场景 '+data.name+'？'))return;
        await send('scenarios'+(exists?'/'+encodeURIComponent(data.name):''),exists?'PUT':'POST',data);
        scenarios=await api('scenarios');draft.scenario=data.name;update(draft);await refresh();notify('场景已保存',false);return;
      }
      if(tab==='fleet') { if(!Array.isArray(data.devices))throw Error('请选择 Fleet JSON');update(data);return; }
      const draft=data.profile_id && data.wifi?.rx_nodes ? data : await send('experiments/import','POST',{
        descriptor:data, options:/^\d{6}_\d{3,}$/.test(name)?{profile_id:name}:{} });
      selected=null;drafts.profile=pretty(draft);render();
    }catch(err){notify(err.message);}
  }
  async function save(draft) {
    if(tab==='profile') {
      const exists=profiles.some(p=>p.profile_id===draft.profile_id);
      if(exists && draft.profile_id!==selected && !await confirmModal('覆盖方案','覆盖已有方案 '+draft.profile_id+'？',true))return;
      await send('profiles'+(exists?'/'+encodeURIComponent(draft.profile_id):''),exists?'PUT':'POST',draft);
    } else await send('fleet','PUT',draft);
    await refresh();
    [profiles,fleet]=await Promise.all([api('profiles'),api('fleet')]);
    if(tab==='profile'){selected=draft.profile_id;drafts.profile=pretty(profiles.find(p=>p.profile_id===selected));}
    else drafts.fleet=pretty(fleet);
    render();notify('配置已保存',false);
  }
  function resizeReceivers(w,count) {
    const available=fleet.devices.filter(d=>d.id!==w.tx_node&&d.capabilities.includes('wifi5300_rx')).map(d=>d.id);
    if(count>available.length)throw Error('可用 RX 设备不足');
    const old=w.rx_nodes, nodes=[...old,...available.filter(id=>!old.includes(id))].slice(0,count);
    const names=new Set(old.map((id,i)=>aliasFor(w,id,i)));
    const aliases=nodes.map((id,i)=>{
      if(old.includes(id))return [id,aliasFor(w,id,old.indexOf(id))];
      let n=i+1;while(names.has('rx'+n))n++;
      names.add('rx'+n);return [id,'rx'+n];
    });
    w.rx_nodes=nodes;w.rx_aliases=Object.fromEntries(aliases);
    w.rx_positions=Object.fromEntries(aliases.filter(([,a])=>Object.hasOwn(w.rx_positions ?? {},a)).map(([,a])=>[a,w.rx_positions[a]]));
  }
  async function action(cmd,target) {
    if(cmd==='import'||cmd==='scene'){el(cmd==='scene'?'scene-file':'config-file').click();return;}
    if(cmd==='new'){selected=null;drafts.profile=pretty(freshProfile(fleet,profiles));render();return;}
    if(cmd==='delete'){
      const id=selected;
      if(!editable || !profiles.some(p=>p.profile_id===id))return;
      if(!await confirmModal('删除采集方案','删除方案 '+id+'？已采集的样本记录将保留。',true))return;
      await send('profiles/'+encodeURIComponent(id),'DELETE');
      revision=-1;await refresh();await show(await api('state'));notify('方案已删除',false);return;
    }
    if(!read())return;
    const draft=read(), w=draft.wifi, [op,arg]=cmd.split('/');
    if(target.dataset.set){writePath(draft,JSON.parse(target.dataset.set),Number(target.value));update(draft);return;}
    if(op==='save'){await save(draft);return;}
    if(op==='export'){download((tab==='profile'?draft.profile_id:'fleet')+'.json',draft);return;}
    if(op==='descriptor'){await exportExperiment(draft);return;}
    if(op==='select'){await send('profiles/'+encodeURIComponent(selected)+'/select','POST');await refresh();return;}
    if(op==='copy'){
      if(/^\d{4}-\d{2}-\d{2}$/.test(draft.experiment_batch))draft.profile_id=nextId(draft.experiment_batch,profiles);
      else {const base=draft.profile_id+'-copy'; let id=base,i=1;while(profiles.some(p=>p.profile_id===id))id=base+'-'+ ++i;draft.profile_id=id;}
      selected=null;drafts.profile=pretty(draft);render();return;
    }
    if(op==='today')draft.experiment_batch=today();
    if(op==='range')draft.index_range=arg==='2'?[draft.index_range[1]+1,draft.index_range[1]+20]:[1,arg==='0'?30:60];
    if(op==='defaults'){
      const position=id=>fleet.devices.find(d=>d.id===id)?.position;
      w.tx_position=position(w.tx_node); w.rx_positions=Object.fromEntries(w.rx_nodes.flatMap((id,i)=>position(id)?[[aliasFor(w,id,i),position(id)]]:[]));
    }
    if(op==='add-rx')resizeReceivers(w,w.rx_nodes.length+1);
    if(op==='remove-rx'){
      const i=Number(arg), id=w.rx_nodes[i], aliases=Object.fromEntries(w.rx_nodes.map((v,j)=>[v,aliasFor(w,v,j)]));
      if(w.rx_positions)delete w.rx_positions[aliases[id]];
      delete aliases[id];w.rx_nodes.splice(i,1);w.rx_aliases=aliases;
    }
    if(op==='compact') {
      const positions=compactPositions(el('compact-rx').value);resizeReceivers(w,positions.length);
      w.rx_positions=Object.fromEntries(w.rx_nodes.map((id,i)=>[aliasFor(w,id,i),positions[i]]));
    }
    if(op==='add-device')draft.devices.push({id:'',label:'',ip:'',capabilities:['wifi5300_rx']});
    if(op==='remove-device')draft.devices.splice(Number(arg),1);
    update(draft);
  }
  container.addEventListener('click',async e=>{
    const target=e.target.closest('[data-edit],[data-set]');if(!target)return;
    try{await action(target.dataset.edit ?? '',target);}catch(err){notify(err.message);}
  });
  return {show,setEditable,get revision(){return revision;}};
}

const attr = path => esc(JSON.stringify(path));
const options = (values,current) => values.map(option => {
  const [id,label] = Array.isArray(option) ? option : [option,option];
  return `<option value="${esc(id)}" ${id===current?'selected':''}>${esc(label)}</option>`;
}).join('');
const label = (text,control) => `<label class="field">${esc(text)}${control}</label>`;
const input = (path,value,type='text',extra='') => `<input data-path="${attr(path)}" type="${type}" ${type==='number'?'step="any"':''} value="${esc(value)}" ${extra}>`;
const field = (text,path,value,type,extra) => label(text,input(path,value,type,extra));
const select = (text,path,current,values) => label(text,`<select data-path="${attr(path)}">${options(values,current)}</select>`);
const grid = (...items) => '<div class="fields">'+items.join('')+'</div>';
const section = (title,...items) => `<section class="card form-card"><div class="card-head"><h2>${esc(title)}</h2></div><div class="form-body">${items.join('')}</div></section>`;
const btn = (cmd,text) => `<button type="button" data-edit="${esc(cmd)}">${esc(text)}</button>`;
const chips = (path,values,suffix='') => '<div class="chips">'+values.map(v => `<button data-set="${attr(path)}" value="${v}">${v}${suffix}</button>`).join('')+'</div>';
const coords = (name,path,xyz,defaults) => `<fieldset><legend>${esc(name)} · m</legend><div class="xyz">${['x','y','z'].map((axis,i)=>
  label(axis,input([...path,i],xyz?.[i],'number',`placeholder="${esc(defaults?.[i] ?? '—')}"`))).join('')}</div></fieldset>`;

const aliasFor = (wifi,id,i) => wifi.rx_aliases && Object.hasOwn(wifi.rx_aliases,id)?wifi.rx_aliases[id]:'rx'+(i+1);
const deviceNames = (fleet,role) => fleet.devices.filter(d=>d.capabilities.includes('wifi5300_'+role)).map(d=>[d.id,d.label && d.label!==d.id ? d.id+' · '+d.label : d.id]);
const modalityDefaults = {mmv:{position:[0,0,0],trace_sample_rate:20},robot:{velocity:0.4,sample_rate:10},acoustic:{frequency:48000}};

function timingPreview(w) {
  const count=Math.round(w?.sample_rate_hz*w?.duration_s), delay=Math.round(1e6/w?.sample_rate_hz);
  return count>=1 && delay>=1 && count*delay<2**31 ? count.toLocaleString('zh-CN')+' 包 · '+delay.toLocaleString('zh-CN')+' µs · OK' : '请调整采样率或时长，发送计数或延时超出范围';
}
function profileForm(p,fleet,scenarios) {
  const w=p.wifi ?? {}, range=p.index_range ?? [], modal=p.modal ?? [], analysis=p.analysis ?? {};
  const sceneNames=[...new Set(['',...scenarios.map(s=>s.name),...(p.scenario?[p.scenario]:[])])];
  const tasks=[...new Set(['tracking','respiration','other',...(p.task?[p.task]:[])])];
  const rxDevices=deviceNames(fleet,'rx'), txDevices=deviceNames(fleet,'tx');
  const rf=(text,k,values,suffix='')=>'<div>'+field(text,['wifi',k],w[k],'number')+chips(['wifi',k],values,suffix)+'</div>';
  const nodes=w.rx_nodes ?? [];
  const rows=nodes.map((id,i)=>{
    const alias=aliasFor(w,id,i), pos=w.rx_positions?.[alias], fallback=fleet.devices.find(d=>d.id===id)?.position;
    return `<div class="rx-map-row" data-rx-row="${i}">${label('RX 别名','<input data-rx="alias" value="'+esc(alias)+'">')}
      ${label('物理 RX','<select data-rx="device">'+options(rxDevices.filter(([v])=>v===id || v!==w.tx_node && !nodes.includes(v)),id)+'</select>')}
      <div class="xyz">${['x','y','z'].map((axis,j)=>label(axis,`<input type="number" step="any" data-rx="${j}" value="${esc(pos?.[j])}" placeholder="${esc(fallback?.[j] ?? '—')}">`)).join('')}</div>
      ${btn('remove-rx/'+i,'删除行')}</div>`;
  });
  const available=rxDevices.some(([id])=>id!==w.tx_node && !nodes.includes(id));
  const date=/^\d{4}-\d{2}-\d{2}$/.test(p.experiment_batch);
  const modalities=['wifi','mmv','robot','acoustic'].map(m=>`<label><input data-modal="${m}" type="checkbox" ${modal.includes(m)?'checked':''} ${m==='wifi'?'disabled':''}> ${m}</label>`).join('');
  return section('实验批次与场景',
    grid(field('方案编号',['profile_id'],p.profile_id),select('运行模式',['mode'],p.mode,[['real','实机 real'],['mock','演示 mock']])),
    grid('<div>'+field('实验日期',['experiment_batch'],date?p.experiment_batch:'','date')+
      (!date?'<small>当前批次：'+esc(p.experiment_batch)+'</small>':'')+'<div class="chips">'+btn('today','设为今日')+'</div></div>',select('实验任务',['task'],p.task,tasks)),
    grid(field('起始序号',['index_range',0],range[0],'number'),field('结束序号',['index_range',1],range[1],'number')),
    '<div class="chips">'+['1-30','1-60','顺延 +20'].map((v,i)=>btn('range/'+i,v)).join('')+'</div>',
    grid(select('场景',['scenario'],p.scenario ?? '',sceneNames.map(v=>[v,v||'未指定'])),btn('scene','导入场景 JSON')),
    field('方案说明',['description'],p.description),field('标签（逗号分隔）',['tags'],p.tags?.join(', ')))+
    section('WiFi 5300 射频与采样',grid(rf('采样率 · Hz','sample_rate_hz',[100,200,500,1000]),rf('采集时长 · s','duration_s',[3,10,20,40],'s')),
    '<output id="timing">'+timingPreview(w)+'</output>',grid(rf('信道','channel',[36,48,64,149,161]),select('带宽',['wifi','bandwidth'],w.bandwidth,['HT20','HT40+','HT40-']))) +
    section('节点映射与三维坐标',select('物理 TX',['wifi','tx_node'],w.tx_node,txDevices.filter(([v])=>!nodes.includes(v))),
    coords('TX 坐标',['wifi','tx_position'],w.tx_position,fleet.devices.find(d=>d.id===w.tx_node)?.position),
    '<div>'+btn('defaults','填入设备默认坐标')+'</div>',...rows,
    `<div><button data-edit="add-rx" ${available?'':'disabled'}>+ 添加 RX</button></div>`,
    label('批量导入 RX 坐标（N; x,y,z; x,y,z）','<input id="compact-rx" placeholder="2; 5.3,11.56,0.8; 5.3,8.36,0.8">')+'<div>'+btn('compact','应用坐标')+'</div>')+
    section('初步分析阈值',grid(...[['最低收包率','min_packet_yield_ratio'],['断流阈值 · s','stall_zero_seconds'],['最大 RX 不平衡率','max_rx_imbalance_ratio'],['天线可用 SNR 阈值 · dB','min_antenna_snr_db']].map(([text,k])=>field(text,['analysis',k],analysis[k],'number'))))+
    section('协同模态元数据','<div class="checks">'+modalities+'</div>',
      modal.includes('mmv')?coords('mmv 坐标',['mmv','position'],p.mmv?.position)+field('mmv 轨迹采样率 · Hz',['mmv','trace_sample_rate'],p.mmv?.trace_sample_rate,'number'):'',
      modal.includes('robot')?grid(field('robot 速度 · m/s',['robot','velocity'],p.robot?.velocity,'number'),field('robot 采样率 · Hz',['robot','sample_rate'],p.robot?.sample_rate,'number')):'',
      modal.includes('acoustic')?field('acoustic 频率 · Hz',['acoustic','frequency'],p.acoustic?.frequency,'number'):'');
}
function usernamePreview(d,defaults) {
  const octets=String(d.ip ?? '').split('.').map(Number), last=octets[3];
  const valid=octets.length===4 && octets.every(n=>Number.isInteger(n)&&n>=0&&n<=255) && last>0 && last%10===0;
  return d.username || defaults.username || ((d.username_rule ?? defaults.username_rule ?? 'wifi-last-octet-div10')==='wifi-last-octet-div10' && valid?'wifi-'+last/10:'请指定用户名');
}
function fleetForm(fleet) {
  const defaults=fleet.defaults ?? {}, fields=[['SSH 端口','ssh_port','number'],['Agent 端口','agent_port','number'],
    ['用户名规则','username_rule'],['默认密码','password','password'],['Agent 目录','agent_remote_dir'],['采集目录','capture_remote_dir']];
  return section('默认连接与路径',grid(...fields.map(([n,k,t])=>field(n,['defaults',k],defaults[k],t))),
    ...['log_to_file_sync','log_to_file_sync_fallback','random_packets'].map(k=>field(k,['defaults','paths',k],defaults.paths?.[k])))+
    '<div class="wall-title"><h2>物理设备</h2>'+btn('add-device','+ 新增设备')+'</div>'+
    (fleet.devices ?? []).map((d,i)=>{
      const path=['devices',i], f=(label,k,type)=>field(label,[...path,k],d[k],type);
      return section(d.id || d.label || '新设备',grid(f('设备 ID','id'),f('设备名称','label'),f('IPv4 地址','ip'),
        '<div class="field">SSH 用户名<output data-user="'+i+'">'+esc(usernamePreview(d,defaults))+'</output></div>'),
        coords('设备坐标',[...path,'position'],d.position),
        '<div class="checks">'+['wifi5300_tx','wifi5300_rx'].map(cap=>`<label><input type="checkbox" data-cap="${cap}" data-device="${i}" ${d.capabilities?.includes(cap)?'checked':''}> ${cap}</label>`).join('')+'</div>',
        grid(f('用户名覆盖','username'),f('密码覆盖','password','password')),'<div>'+btn('remove-device/'+i,'删除设备')+'</div>');
    }).join('');
}
