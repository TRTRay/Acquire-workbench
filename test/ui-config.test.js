import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkbenchServer } from '../server.js';
import { Workbench } from '../src/workbench.js';
import { batchTag, sampleKey, rxAliasMap, validateProfile, toExperimentDescriptor, fromExperimentDescriptor } from '../src/profile.js';
import { validateScenario } from '../src/scenario.js';

const json = file => JSON.parse(readFileSync(file,'utf8'));
const fleet=json(new URL('../configs/fleet.json',import.meta.url));
const profile=json(new URL('../configs/profiles/mock-demo.json',import.meta.url));
const room=json(new URL('../configs/scenarios/BL55_B122.json',import.meta.url));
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
  assert.deepEqual(await(await call('scenarios')).json(),[room]);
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
  assert.deepEqual(await(await call('scenarios')).json(),[changed,room]);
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
  assert.deepEqual(state.devices[1].last_sample,{sample_index:1,sample_key:'261205_001',packet_count:50,expected_count:50,yield_ratio:1,verdict:'valid'});
  delete b.runs[0].sample_key;delete b.runs[0].rx_aliases;delete b.runs[0].metadata.wifi.rx_aliases;
  b.tagRun(manifest.id,{verdict:'invalid',note:'复核'});
  const [r]=b.snapshot().history;assert.equal(r.sample_key,'261205_001');assert.equal(r.auto_verdict,'valid');assert.equal(r.manual_overridden,true);
  assert.deepEqual(r.rx_yields[1],{node_id:'wifi-14',rx_alias:'rx2',packet_count:50,expected_count:50,yield_ratio:1});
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
