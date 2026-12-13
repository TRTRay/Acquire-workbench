import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkbenchServer } from '../server.js';
import { Workbench } from '../src/workbench.js';
import { batchTag, sampleKey, rxAliasMap, validateProfile, toExperimentDescriptor, fromExperimentDescriptor, listProfiles, saveProfile } from '../src/profile.js';
import { AtomJsonStore } from '../src/store.js';
import { validateScenario } from '../src/scenario.js';

const json = file => JSON.parse(readFileSync(file,'utf8'));
const fleet=json(new URL('../configs/fleet.json',import.meta.url));
const profile=json(new URL('../configs/profiles/mock-demo.json',import.meta.url));
const room=json(new URL('../configs/scenarios/BL55_B122.json',import.meta.url));
const defaultRoom=json(new URL('../configs/scenarios/default_13x13.json',import.meta.url));
const xyA={'rx1':[5.3,11.56,.8],'rx2':[5.3,8.36,.8]};
const tracking={experiment_batch:'2025-04-06',task:'tracking',modal:['wifi','robot'],index_range:[1,30],
  wifi:{tx_position:[8.5,9.96,.8],rx_positions:xyA,sample_rate:1000,bandwidth:20000000},robot:{velocity:.4,sample_rate:10}};
const radar={experiment_batch:'2026-01-26',task:'tracking',modal:['wifi','mmv'],index_range:[121,140],
  wifi:{tx_position:[0,0,0],rx_positions:{rx1:[1.6397,3.2712,0],rx2:[-1.6056,3.2156,0]},sample_rate:1000,bandwidth:20000000},
  mmv:{position:[0,0,0],trace_sample_rate:10}};

function temporary(t) {
  const dir=mkdtempSync(join(tmpdir(),'wimap-ui-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('lab batch and sample identifiers preserve custom batches and wider indices',()=>{
  for(const batch of ['2025-04-06','2025/04/06','20250406','250406']){
    assert.equal(batchTag(batch),'250406');
    assert.equal(sampleKey(batch,1),'250406_001');
    assert.equal(sampleKey(batch,1200),'250406_1200');
    assert.equal(sampleKey(batch,null),null);
  }
  assert.equal(sampleKey(' lab A ',0),'lab-A_000');
});

test('SensingData 250406_001 and 260126_001 descriptors round-trip independently of sample range',()=>{
  for(const [input,id] of [[tracking,'250406_001'],[radar,'260126_001']]){
    const draft=fromExperimentDescriptor(input,fleet);
    assert.equal(draft.profile_id,id);
    assert.equal(draft.wifi.tx_node,'wifi-8');
    assert.deepEqual(rxAliasMap(draft),{'wifi-13':'rx1','wifi-14':'rx2'});
    assert.deepEqual(toExperimentDescriptor(draft,fleet),input);
    assert.deepEqual(validateProfile(draft,fleet),draft);
  }
});

test('CLI spellings, array RX positions, top-level WiFi fields, and 40 MHz use the lab mapping',()=>{
  const {experiment_batch,wifi,...base}=tracking;
  for(const typo of ['experiment_banch','experiment_branch']){
    const draft=fromExperimentDescriptor({...base,[typo]:experiment_batch.replaceAll('-','/'),...wifi,
      rx_positions:Object.values(xyA),bandwidth:40000000},fleet,{profile_id:'250406_007',mode:'real'});
    assert.equal(draft.profile_id,'250406_007');
    assert.equal(draft.mode,'real');assert.equal(draft.wifi.bandwidth,'HT40+');
    assert.deepEqual(draft.wifi.rx_positions,xyA);
    delete draft.wifi.rx_aliases;delete draft.wifi.tx_position;delete draft.wifi.rx_positions;
    assert.deepEqual(toExperimentDescriptor(draft,fleet).wifi,{...wifi,bandwidth:40000000});
  }
  assert.throws(()=>fromExperimentDescriptor(tracking,{devices:fleet.devices.slice(0,2)}));
});

test('metadata, positions and effective aliases are validated and only selected modality blocks export',()=>{
  const input={...tracking,modal:['acoustic','robot','wifi','mmv'],description:'走动',tags:['baseline'],
    environment:{location:'B122',notes:'空场'},scenario:room.name,mmv:radar.mmv,acoustic:{frequency:48000}};
  const p=fromExperimentDescriptor(input,fleet);
  const out=toExperimentDescriptor(p,fleet);assert.deepEqual(out.modal,['wifi','mmv','robot','acoustic']);
  assert.deepEqual(Object.keys(out).slice(-4),out.modal);assert.deepEqual(out.environment,input.environment);
  assert.equal(toExperimentDescriptor({...p,modal:['wifi']},fleet).mmv,undefined);
  for(const bad of [{description:3},{tags:['x',3]},{environment:{notes:3}},{robot:{velocity:0,sample_rate:2}},
    {mmv:{position:[0,0,0],trace_sample_rate:0.5}},{acoustic:{frequency:-1}}]) assert.throws(()=>validateProfile({...p,...bad},fleet));
  for(const w of [{rx_aliases:{'wifi-14':'rx1'}},{rx_aliases:{'wifi-8':'tx'}},{rx_aliases:{'wifi-13':'../escape'}},
    {rx_positions:{rx3:[0,0,0]}},{tx_position:[1,2,Infinity]}])assert.throws(()=>validateProfile({...p,wifi:{...p.wifi,...w}},fleet));
});

test('scenario HTTP repository validates shapes, origin, path, sorting, and atomic updates in the configured directory',async t=>{
  const dir=temporary(t);cpSync(new URL('../configs/',import.meta.url),dir,{recursive:true});
  const b=new Workbench({configDir:dir});
  const server=createWorkbenchServer(b);server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const base='http://127.0.0.1:'+server.address().port;
  const call=(path,method='GET',body,origin=base)=>fetch(base+'/api/'+path,{method,headers:{Origin:origin},body:JSON.stringify(body)});
  assert.deepEqual(await(await call('scenarios')).json(),[room,defaultRoom]);
  const scene={name:'A1',description:'示例',vert_walls:[[2,-1,5]],hori_walls:[],invalid_block:[]};
  for(const [path,method] of [['scenarios','POST'],['scenarios/A1','PUT']])assert.equal((await call(path,method,scene,'https://example.invalid')).status,403);
  for(const bad of [{name:'../X'},{description:0},{vert_walls:[[1,2]]},{hori_walls:[[1,2,'3']]},{invalid_block:[[0,1,2,null]]}])
    assert.equal((await call('scenarios','POST',{...scene,...bad})).status,400);
  assert.throws(()=>validateScenario({...scene,vert_walls:[[0,Infinity,1]]}));
  assert.equal((await call('scenarios','POST',scene)).status,200);
  assert.equal((await call('scenarios','POST',scene)).status,409);
  assert.equal((await call('scenarios/A1','PUT',{...scene,name:'B1'})).status,400);
  assert.equal((await call('scenarios/B1','PUT',{...scene,name:'B1'})).status,404);
  const changed={...scene,description:'更新',invalid_block:[[-1,2,1,3]]};
  assert.equal((await call('scenarios/A1','PUT',changed)).status,200);
  assert.deepEqual(json(join(dir,'scenarios','A1.json')),changed);
  assert.equal(readdirSync(join(dir,'scenarios')).some(f=>f.endsWith('.tmp')),false);
  assert.deepEqual(await(await call('scenarios')).json(),[changed,room,defaultRoom]);
  assert.equal((await call('profiles/%6Dock-demo/select','POST')).status,200);
  assert.equal((await call('profiles/%ZZ/select','POST')).status,400);
  const draft=await(await call('experiments/import','POST',{descriptor:radar})).json();
  assert.deepEqual(await(await call('experiments/export','POST',draft)).json(),radar);
});

test('editable preparation, capture manifest, progress, idle RX yield and pre-upgrade history resolve per batch and task',async t=>{
  const dir=temporary(t), p=structuredClone(profile);
  p.experiment_batch='2026-12-05';p.index_range=[1,3];
  Object.assign(p.wifi,{duration_s:.05,pre_roll_ms:0,post_roll_ms:0,tx_position:[9,8,1],rx_positions:{rx1:[1,2,3]}});
  const b=new Workbench({fleet,profile:p,captureDir:dir,pollMs:5});
  let state=b.snapshot();
  assert.equal(state.batch_tag,'261205');assert.equal(state.sample_key_preview,'261205_001');
  assert.deepEqual(state.scenario_data,room);assert.deepEqual(state.devices.map(d=>d.rx_alias),['tx','rx1','rx2']);
  assert.deepEqual(state.devices.map(d=>d.position),[[9,8,1],[1,2,3],xyA.rx2]);assert.equal(state.devices[1].last_sample,null);
  await assert.rejects(b.command('preflight'));await assert.rejects(b.command('start'));
  for(const action of ['setup','preflight','deploy','setup','preflight','setup','preflight','start'])await b.command(action);
  const deadline=Date.now()+3000;while(!b.runs.length && Date.now()<deadline)await delay(10);
  state=b.snapshot();assert.equal(state.phase,'ready');assert.equal(state.sample_key_preview,'261205_002');
  const manifest=json(join(dir,p.experiment_batch,p.task,'sample-001','manifest.json'));
  assert.deepEqual(manifest.rx_aliases,rxAliasMap(p));assert.equal(manifest.sample_key,'261205_001');
  assert.deepEqual(state.batch_progress,{total:3,completed:1,valid:1,invalid:0,remaining:2});
  const rx1Snr = state.devices[1].last_sample.antenna_snr;
  assert.ok(rx1Snr && rx1Snr.threshold_db === 15 && rx1Snr.usable_count === 2 && rx1Snr.antennas.length === 3);
  assert.deepEqual(state.devices[1].last_sample,{sample_index:1,sample_key:'261205_001',packet_count:50,expected_count:50,yield_ratio:1,verdict:'valid',antenna_snr:rx1Snr});
  assert.equal(manifest.artifacts[1].antenna_snr.usable_count, 2);
  assert.equal(manifest.artifacts[2].antenna_snr.usable_count, 3);
  delete b.runs[0].sample_key;delete b.runs[0].rx_aliases;delete b.runs[0].metadata.wifi.rx_aliases;
  b.tagRun(manifest.id,{verdict:'invalid',note:'复核'});
  const [r]=b.snapshot().history;assert.equal(r.sample_key,'261205_001');assert.equal(r.auto_verdict,'valid');assert.equal(r.manual_overridden,true);
  const rx2Snr = r.rx_yields[1].antenna_snr;
  assert.ok(rx2Snr && rx2Snr.threshold_db === 15 && rx2Snr.usable_count === 3 && rx2Snr.antennas.length === 3);
  assert.deepEqual(r.rx_yields[1],{node_id:'wifi-14',rx_alias:'rx2',packet_count:50,expected_count:50,yield_ratio:1,antenna_snr:rx2Snr});
  assert.equal(b.snapshot().batch_progress.invalid,1);
  b.controls().putProfile({...p,task:'respiration',scenario:'旧场景'},p.profile_id);
  state=b.snapshot();assert.equal(state.devices[1].last_sample,null);assert.equal(state.scenario_data,null);assert.equal(state.batch_progress.completed,0);
  assert.ok(existsSync(join(dir,p.experiment_batch,'tracking','sample-001','tx.meta.json')));
});

test('an interrupted demo retains partial RX counts and the planned denominator in the idle wall',async()=>{
  const p=structuredClone(profile);
  Object.assign(p.wifi,{duration_s:5,pre_roll_ms:0,post_roll_ms:0});
  const b=new Workbench({profile:p,fleet,pollMs:5});
  for(const cmd of ['setup','preflight','start'])await b.command(cmd);
  await delay(25);
  await b.command('abort');
  const s=b.snapshot(), rx=s.devices[1].last_sample;
  assert.equal(rx.verdict,'invalid');assert.equal(rx.expected_count,5000);
  assert.ok(rx.packet_count>0 && rx.packet_count<rx.expected_count);
  assert.equal(rx.yield_ratio,rx.packet_count/5000);
  assert.deepEqual(s.retake_queue,[1]);
});

test('omitted fixed WiFi settings receive defaults and the 13 metre scenario is a closed empty room',()=>{
  const p=structuredClone(profile), fields=['tx_rate_hex','packet_length','inject_mode','pre_roll_ms','post_roll_ms'];
  for(const k of fields)delete p.wifi[k];
  const w=validateProfile(p,fleet).wifi;
  assert.deepEqual(fields.map(k=>w[k]),['0x4101',100,1,200,300]);
  assert.deepEqual(defaultRoom,{name:'default_13x13',description:'默认 13m × 13m 空间',
    vert_walls:[[0,0,13],[13,0,13]],hori_walls:[[0,0,13],[13,0,13]],invalid_block:[]});
});

async function httpBench(t,b) {
  const server=createWorkbenchServer(b);server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const base='http://127.0.0.1:'+server.address().port;
  return async(path,method='GET',body)=>{
    const response=await fetch(base+'/api/'+path,{method,headers:{Origin:base},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  };
}

test('profile deletion supports non-active, active and final profile, persists empty mode, and auto-installs a new profile',async t=>{
  const dir=temporary(t), configDir=join(dir,'configs'), profileDir=join(configDir,'profiles'), storePath=join(dir,'state.json');
  new AtomJsonStore(join(configDir,'fleet.json')).save(fleet);
  assert.deepEqual(listProfiles(profileDir,fleet),[]);
  let b=new Workbench({configDir,storePath});
  assert.equal(b.acquisition.managed,true);assert.equal(b.snapshot().selected_profile,null);
  for(const id of ['mock-demo','second','third'])saveProfile(profileDir,{...profile,profile_id:id},fleet);
  b=new Workbench({configDir,storePath});const c=b.controls(), call=await httpBench(t,b);
  c.setMode(undefined,2);
  let result=await call('profiles/third','DELETE');
  assert.equal(result.status,200);assert.equal(result.body.selected_profile,'mock-demo');assert.equal(result.body.target_index,2);
  assert.equal(existsSync(join(profileDir,'third.json')),false);
  result=await call('profiles/mock-demo','DELETE');
  assert.equal(result.status,200);assert.equal(result.body.selected_profile,'second');assert.equal(result.body.target_index,null);
  assert.equal(c.retakeIndex,null);assert.equal(existsSync(join(profileDir,'mock-demo.json')),false);
  result=await call('profiles/second','DELETE');
  assert.equal(result.status,200);
  const empty=result.body;
  for(const k of ['selected_profile','plan','batch_tag','sample_key_preview','scenario_data','target_index','pending_prompt','next_index','next_sequential_index','latest_sample_index','active'])assert.equal(empty[k],null,k);
  for(const k of ['profiles','batch_samples','retake_queue','devices'])assert.deepEqual(empty[k],[],k);
  assert.equal(empty.profile_managed,true);assert.equal(empty.mode,'mock');assert.equal(empty.phase,'idle');assert.equal(empty.next_is_retake,false);
  assert.deepEqual(empty.batch_progress,{total:0,completed:0,valid:0,invalid:0,remaining:0});
  assert.deepEqual(c.latest(),new Map());assert.deepEqual(c.queue(),[]);
  assert.deepEqual(listProfiles(profileDir,fleet),[]);assert.equal(json(storePath).profile_managed,true);
  const restored=new Workbench({configDir,storePath});assert.deepEqual(restored.snapshot().profiles,[]);assert.equal(restored.snapshot().selected_profile,null);
  assert.equal(restored.acquisition.managed,true);assert.equal(restored.snapshot().profile_managed,true);
  for(const path of ['commands/deploy','commands/setup','commands/preflight','commands/start','commands/abort',
    'devices/reset-all-rx','devices/reset-recommended','devices/wifi-13/reset-nic','capture-mode']){
    const result=await call(path,'POST',path==='capture-mode'?{mode:'sequential'}:undefined);
    assert.equal(result.status,409,path);assert.equal(result.body.error,'当前无可用采集方案，请先新建或导入方案');
  }
  assert.throws(()=>c.setMode('retake'),{status:409});await assert.rejects(c.prepare('setup'),{status:409});
  await assert.rejects(c.start(),{status:409});await assert.rejects(c.reset([]),{status:409});
  result=await call('profiles','POST',{...profile,profile_id:'new-profile',scenario:'default_13x13'});
  assert.equal(result.status,200);assert.equal(result.body.selected_profile,'new-profile');assert.deepEqual(result.body.scenario_data,null);
  assert.equal(new Workbench({configDir,storePath}).snapshot().selected_profile,'new-profile');
  assert.equal((await call('profiles/missing','DELETE')).status,404);
});

test('managed startup ignores a stale selected ID, while applying a legacy plan exits managed mode',t=>{
  const dir=temporary(t), store=new AtomJsonStore(join(dir,'state.json'));
  store.save({profile_managed:true,selected_profile:'removed',target_index:1});
  const b=new Workbench({fleet,profiles:[profile],store});assert.equal(b.snapshot().selected_profile,'mock-demo');
  assert.equal(b.snapshot().target_index,null);
  const legacy=new Workbench().plan;
  b.applyPlan(legacy,b.revision);assert.equal(b.acquisition.managed,false);assert.equal(b.acquisition.selected,null);
  assert.equal(b.snapshot().plan.experiment_batch,legacy.experiment_batch);assert.equal(b.snapshot().profile_managed,undefined);
});

async function capture(b) {
  const before=b.runs.length;await b.command('start');
  const end=Date.now()+3000;while(b.runs.length===before && Date.now()<end)await delay(10);
  assert.equal(b.runs.length,before+1);assert.equal(b.phase,'ready');return b.runs[0];
}

test('explicit targets support valid, invalid and uncaptured samples, persist, clear after completion, and archive valid attempts',async t=>{
  const dir=temporary(t), p=structuredClone(profile);
  p.experiment_batch='2026-12-05';p.index_range=[1,4];Object.assign(p.wifi,{duration_s:.03,pre_roll_ms:0,post_roll_ms:0});
  const opts={fleet,profile:p,captureDir:join(dir,'captures'),storePath:join(dir,'state.json'),pollMs:5};
  const b=new Workbench(opts), c=b.controls(), call=await httpBench(t,b);
  for(const action of ['setup','preflight'])await b.command(action);
  const original=await capture(b);assert.equal(original.verdict,'valid');
  let result=await call('capture-mode','POST',{target_index:1});
  assert.equal(result.status,200);assert.equal(result.body.next_index,1);assert.equal(result.body.next_is_retake,true);
  assert.equal(result.body.capture_mode,'sequential');assert.deepEqual(result.body.retake_queue,[]);
  assert.equal(new Workbench(opts).snapshot().target_index,1);
  for(const index of [0,5,1.5,'2',false]){
    const result=await call('capture-mode','POST',{mode:'retake',target_index:index});
    assert.equal(result.status,400);assert.equal(result.body.error,'样本编号超出方案范围');assert.equal(c.mode,'sequential');assert.equal(c.targetIndex,1);
  }
  assert.equal((await call('capture-mode','POST',{mode:'other'})).status,400);
  const retake=await capture(b);assert.equal(retake.sample_index,1);assert.equal(retake.attempt,2);
  const archive=join(retake.directory,'_attempts','attempt-01-valid');
  assert.equal(json(join(archive,'manifest.json')).id,original.id);assert.ok(existsSync(join(archive,'tx.meta.json')));
  assert.equal(json(join(retake.directory,'manifest.json')).id,retake.id);assert.equal(original.directory,archive);
  assert.equal(c.targetIndex,null);assert.equal(json(opts.storePath).target_index,null);assert.equal(b.snapshot().next_index,2);
  b.tagRun(retake.id,{verdict:'invalid',note:'走位偏差'});
  let row=b.snapshot().batch_samples[0];
  assert.equal(row.auto_verdict,'valid');assert.equal(row.verdict,'invalid');assert.equal(row.manual_overridden,true);
  assert.equal(row.note,'走位偏差');assert.equal(row.total_attempts,2);assert.equal(row.in_retake_queue,true);
  assert.equal(row.sample_key,'261205_001');assert.equal(row.rx_yields.length,2);assert.deepEqual(row.reasons,[]);
  result=await call('capture-mode','POST',{mode:'retake',sample_index:1});
  assert.equal(result.body.target_index,1);assert.equal(c.retakeIndex,1);assert.equal(result.body.next_is_retake,true);
  result=await call('capture-mode','POST',{target_index:4,sample_index:1});
  assert.equal(result.body.target_index,4);assert.equal(result.body.next_is_retake,false);assert.equal(result.body.capture_mode,'retake');
  const fourth=await capture(b);assert.equal(fourth.sample_index,4);assert.equal(c.targetIndex,null);
  assert.equal(b.snapshot().next_index,1);assert.equal(b.snapshot().latest_sample_index,4);
  assert.deepEqual(b.snapshot().batch_samples.map(r=>r.sample_index),[1,4]);
  c.setMode(undefined,3);c.setMode(undefined,null);assert.equal(c.targetIndex,null);assert.equal(b.snapshot().next_index,1);
  c.setMode(undefined,1);c.setMode('sequential');assert.equal(c.targetIndex,null);assert.equal(c.retakeIndex,null);assert.equal(b.snapshot().next_index,2);
  c.setMode(undefined,3);c.select(p.profile_id);assert.equal(c.targetIndex,null);
  c.setMode(undefined,2);await b.command('setup');await b.command('preflight');await b.command('start');
  assert.throws(()=>c.removeProfile(p.profile_id),{status:409});assert.throws(()=>c.setMode(undefined,1),{status:409});
  const end=Date.now()+3000;while(b.active && Date.now()<end)await delay(10);assert.equal(b.active,null);
  c.removeProfile(p.profile_id);assert.equal(b.snapshot().history.length,4);assert.deepEqual(b.snapshot().batch_samples,[]);
});

test('min_antenna_snr_db round-trips via profile API, drives mock SNR verdict, and appears in UI assets',async t=>{
  const dir=temporary(t), p=structuredClone(profile);
  p.profile_id='snr-check';
  Object.assign(p.wifi,{duration_s:.04,pre_roll_ms:0,post_roll_ms:0});
  p.analysis={...p.analysis,min_antenna_snr_db:24};
  const b=new Workbench({fleet,profiles:[profile],captureDir:join(dir,'captures'),storePath:join(dir,'state.json'),pollMs:5});
  const call=await httpBench(t,b);
  assert.equal((await call('profiles','POST',p)).status,200);
  const profilesList=(await call('profiles')).body;
  const saved=profilesList.find(x=>x.profile_id==='snr-check');
  assert.equal(saved.analysis.min_antenna_snr_db,24);
  assert.equal((await call('profiles/snr-check/select','POST')).status,200);
  for(const cmd of ['deploy','setup','preflight','start']) assert.equal((await call('commands/'+cmd,'POST')).status,200);
  const end=Date.now()+3000;while(!b.runs.length && Date.now()<end)await delay(10);
  const state=(await call('state')).body;
  // At 24 dB threshold, first mock RX [9.4, 21.8, 26.3] has only 1 usable antenna -> invalid
  assert.equal(state.history[0].verdict,'invalid');
  assert.equal(state.history[0].rx_yields[0].antenna_snr.threshold_db,24);
  assert.equal(state.history[0].rx_yields[0].antenna_snr.usable_count,1);
  assert.equal(state.devices[1].last_sample.antenna_snr.usable_count,1);
  assert.equal(state.pending_prompt,null);
  const manifest=(await call('runs/'+state.history[0].id)).body;
  assert.equal(manifest.artifacts[1].antenna_snr.threshold_db,24);
  assert.equal(manifest.artifacts[1].antenna_snr.usable_count,1);
  const configsSrc=readFileSync(new URL('../public/configs.js',import.meta.url),'utf8');
  const consoleSrc=readFileSync(new URL('../public/console.js',import.meta.url),'utf8');
  assert.match(configsSrc,/min_antenna_snr_db/);
  assert.match(consoleSrc,/low_antenna_snr/);
  assert.match(consoleSrc,/antenna_snr/);
});
