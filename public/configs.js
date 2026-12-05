import { api, download, esc } from './ui.js';

export function mountConfigs(container, notify, refresh) {
  let tab='profile', selected, profiles=[], fleet, state, revision=-1, request=0;
  const el = id => container.querySelector('#'+id);
  async function show(s) {
    state=s; revision=s.revision;
    const ticket=++request;
    try {
      const values=await Promise.all([api('fleet'),api('profiles')]);
      if (ticket!==request) return;
      [fleet,profiles]=values; selected=s.selected_profile; render();
    } catch(e) { notify(e.message); }
  }
  function render() {
    const profile=tab==='profile';
    const value=profile ? profiles.find(p=>p.profile_id===selected) : fleet;
    container.innerHTML=`<div class="page-title"><h1>Configs</h1><div class="actions">
      <button id="import">Import JSON</button><button id="export">Export JSON</button><button class="primary" id="save">Save</button></div></div>
      <div class="control-strip"><div class="segments"><button id="fleet-tab" aria-pressed="${!profile}">Fleet</button><button id="profile-tab" aria-pressed="${profile}">Profile</button></div>
      ${profile?'<div class="actions"><select id="editing" aria-label="Profile to edit">'+profiles.map(p=>'<option>'+esc(p.profile_id)+'</option>').join('')+'</select><button id="select">Select profile</button></div>':''}</div>
      <div class="editor-grid"><section class="card"><div class="card-head"><h2>${profile?'Capture parameters':'Device inventory'}</h2></div><div class="form-body" id="fields"></div></section>
      <section class="card"><div class="card-head"><h2>${profile?'Profile':'Fleet'} JSON</h2></div><textarea id="config-json" spellcheck="false" aria-label="Configuration JSON"></textarea></section></div>
      <input id="config-file" type="file" accept=".json,application/json" hidden>`;
    if(profile) el('editing').value=selected;
    const source=el('config-json');
    function field(label,path,value,type='text'){
      return `<label class="field">${esc(label)}<input type="${type}" step="any" data-path="${esc(path)}" value="${esc(value)}"></label>`;
    }
    function preview(draft) {
      if(!profile) return;
      const w=draft.wifi ?? {}, count=Math.round(w.duration_s*w.sample_rate_hz), delay=Math.round(1e6/w.sample_rate_hz);
      el('timing').textContent=count>=1 && delay>=1 && count*delay<2**31 ? count.toLocaleString()+' packets · '+delay.toLocaleString()+' µs delay' : 'Invalid TX timing';
    }
    function fields(draft) {
      if(profile){
        const w=draft.wifi ?? {};
        el('fields').innerHTML=field('Profile ID','profile_id',draft.profile_id)+field('Batch','experiment_batch',draft.experiment_batch)+
          field('Task','task',draft.task)+field('TX node','wifi.tx_node',w.tx_node)+field('RX nodes (comma separated)','wifi.rx_nodes',(w.rx_nodes??[]).join(', '))+
          '<div class="fields">'+field('Sample rate (Hz)','wifi.sample_rate_hz',w.sample_rate_hz,'number')+field('Duration (s)','wifi.duration_s',w.duration_s,'number')+'</div>'+
          '<output id="timing"></output>'+field('Channel','wifi.channel',w.channel,'number')+field('Bandwidth','wifi.bandwidth',w.bandwidth)+field('TX rate','wifi.tx_rate_hex',w.tx_rate_hex);
        preview(draft);
      } else {
        el('fields').innerHTML=(draft.devices??[]).map((d,i)=>'<fieldset><legend>'+esc(d.id)+'</legend><div class="fields">'+
          field('Device ID','devices.'+i+'.id',d.id)+field('IPv4','devices.'+i+'.ip',d.ip)+
          field('Label','devices.'+i+'.label',d.label)+field('Username override','devices.'+i+'.username',d.username)+'</div></fieldset>').join('');
      }
    }
    function update(draft){ source.value=JSON.stringify(draft,null,2); fields(draft); }
    update(value);
    source.oninput=()=>{try{fields(JSON.parse(source.value));}catch{if(profile&&el('timing'))el('timing').textContent='Check JSON syntax';}};
    el('fields').oninput=e=>{
      const input=e.target.closest('[data-path]');if(!input)return;
      try {
        const draft=JSON.parse(source.value), path=input.dataset.path.split('.'), key=path.pop();
        const obj=path.reduce((v,k)=>v[k],draft);
        if(key==='username' && !input.value) delete obj[key];
        else obj[key]=key==='rx_nodes'?input.value.split(',').map(v=>v.trim()).filter(Boolean):input.type==='number'?input.valueAsNumber:input.value;
        source.value=JSON.stringify(draft,null,2); preview(draft);
      } catch(err){notify(err.message);}
    };
    el('profile-tab').onclick=()=>{tab='profile';render();};
    el('fleet-tab').onclick=()=>{tab='fleet';render();};
    if(profile){
      el('editing').onchange=e=>{selected=e.target.value;render();};
      el('select').onclick=async()=>{try{await api('profiles/'+selected+'/select',{method:'POST'});await refresh();}catch(e){notify(e.message);}};
    }
    el('export').onclick=()=>{try{const d=JSON.parse(source.value);download((profile?d.profile_id:'fleet')+'.json',d);}catch(e){notify(e.message);}};
    el('import').onclick=()=>el('config-file').click();
    el('config-file').onchange=async e=>{try{const f=e.target.files[0];if(f){if(f.size>262144)throw Error('File exceeds 256 KiB');update(JSON.parse(await f.text()));}}catch(err){notify(err.message);}};
    el('save').onclick=async()=>{
      try{
        const d=JSON.parse(source.value), exists=profiles.some(p=>p.profile_id===d.profile_id);
        await api(profile ? 'profiles'+(exists?'/'+encodeURIComponent(d.profile_id):'') : 'fleet',
          {method:profile&&!exists?'POST':'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)});
        profiles=await api('profiles');fleet=await api('fleet'); if(profile)selected=d.profile_id;
        render(); notify('Configuration saved.',false); await refresh();
      }catch(e){notify(e.message);}
    };
  }
  return { show,get revision(){return revision;} };
}
