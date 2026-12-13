import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { AtomJsonStore } from '../src/store.js';
import { loadFleet, resolveDevice, saveFleet, validateFleet } from '../src/fleet.js';
import { validateProfile, fromTiming, timing, saveProfile, loadProfile, listProfiles, deleteProfile } from '../src/profile.js';
import { analyzeRun } from '../src/analyzer.js';
import { askpassFile, deployFleet, ensureReceiver, loggerSha256, resolveSettings } from '../src/ssh-ops.js';
import { Workbench } from '../src/workbench.js';
import { createWorkbenchServer } from '../server.js';

const read = path => JSON.parse(readFileSync(path,'utf8'));
const fleet = loadFleet(new URL('../configs/fleet.json',import.meta.url));
const profile = {
  schema_version: 1,
  profile_id: 'real-1tx2rx-1000hz-10s',
  mode: 'real',
  experiment_batch: '2025-04-06',
  task: 'tracking',
  scenario: 'BL55_B122',
  index_range: [1, 60],
  modal: ['wifi'],
  wifi: {
    channel: 64,
    bandwidth: 'HT20',
    tx_rate_hex: '0x4101',
    sample_rate_hz: 1000,
    duration_s: 10,
    packet_length: 100,
    inject_mode: 1,
    pre_roll_ms: 200,
    post_roll_ms: 300,
    tx_node: 'wifi-8',
    rx_nodes: ['wifi-13', 'wifi-14'],
    rx_aliases: { 'wifi-13': 'rx1', 'wifi-14': 'rx2' },
    tx_position: [8.5, 9.96, 0.8],
    rx_positions: { rx1: [5.3, 11.56, 0.8], rx2: [5.3, 8.36, 0.8] }
  },
  analysis: { stall_zero_seconds: 2.5, min_packet_yield_ratio: 0.95, max_rx_imbalance_ratio: 0.35 }
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function temp(t) {
  const dir=mkdtempSync(join(tmpdir(),'wimap-p2-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true})); return dir;
}
async function listen(t,server) {
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>{server.closeAllConnections(); return new Promise(resolve=>server.close(resolve));});
  return 'http://127.0.0.1:'+server.address().port;
}

test('fleet validation, credentials, per-node executable paths and file round trip',t=>{
  const dir=temp(t);
  const d=resolveDevice({...fleet.devices[0],password:'node pass',paths:{random_packets:'/home/{username}/tx'}},fleet.defaults);
  assert.equal(d.username,'wifi-8');assert.equal(d.password,'node pass');assert.equal(d.paths.random_packets,'/home/wifi-8/tx');
  assert.equal(d.paths.log_to_file_sync_fallback,'/home/wifi-8/wimap-agent/bin/log_to_file_sync');
  for(const bad of [{id:'../escape'},{id:'CON'},{ip:'0.0.0.71'},{agent_port:0},{position:[1,2]},{paths:{random_packets:'/a/../b'}}]) {
    assert.throws(()=>validateFleet({...fleet,devices:[{...fleet.devices[0],...bad}]}));
  }
  assert.throws(()=>validateFleet({...fleet,devices:[fleet.devices[0],fleet.devices[0]]}));
  saveFleet(join(dir,'fleet.json'),fleet); assert.deepEqual(loadFleet(join(dir,'fleet.json')),fleet);
});

test('profiles validate hardware roles, arithmetic limits and filename identity',t=>{
  assert.deepEqual(timing(1000,3),{count:3000,delay_us:1000});
  assert.deepEqual(fromTiming(3000,1000),{sample_rate_hz:1000,duration_s:3});
  assert.deepEqual(timing(60,0.5),{count:30,delay_us:16667});
  assert.throws(()=>timing(1,2148),/32-bit/);
  for(const w of [{rx_nodes:['wifi-8']},{rx_nodes:['none']},{rx_nodes:[]},{duration_s:-1},{tx_rate_hex:'bad'}]) {
    assert.throws(()=>validateProfile({...profile,wifi:{...profile.wifi,...w}},fleet));
  }
  const dir=temp(t);saveProfile(dir,profile,fleet);
  assert.deepEqual(listProfiles(dir,fleet),[loadProfile(dir,profile.profile_id,fleet)]);
  deleteProfile(dir,profile.profile_id);assert.deepEqual(listProfiles(dir,fleet),[]);
});

test('atomic JSON replacement and restart ignore an interrupted staging write',t=>{
  const dir=temp(t), path=join(dir,'state','workbench-state.json'), store=new AtomJsonStore(path);
  const state={selected_profile:'mock-demo',runs:[{attempt:1,verdict:'invalid'}],events:[],retake_queue:[1]};
  store.save(state);writeFileSync(path+'.interrupted.tmp','{"selected');assert.deepEqual(new AtomJsonStore(path).load(),state);
  store.save({...state,retake_queue:[]});assert.deepEqual(store.load().retake_queue,[]);
  assert.deepEqual(readdirSync(join(dir,'state')).sort(),['workbench-state.json','workbench-state.json.interrupted.tmp']);
});

test('SSH helper is private and single-quotes literal secrets, fallback uploads only when missing',async()=>{
  const helper=askpassFile("a'b $PATH");assert.equal(helper.mode,0o700);
  assert.equal(helper.bytes.toString(),"#!/bin/sh\nprintf '%s\\n' 'a'\\''b $PATH'\n");
  const cfg=resolveSettings(fleet.devices[0],fleet.defaults), installs=[];
  assert.equal(await ensureReceiver(cfg,async()=>true,p=>installs.push(p)),cfg.paths.log_to_file_sync);
  assert.deepEqual(installs,[]);
  assert.equal(await ensureReceiver(cfg,async()=>false,p=>installs.push(p)),cfg.dir+'/bin/log_to_file_sync');
  assert.deepEqual(installs,[cfg.paths.log_to_file_sync_fallback]);
  assert.equal(sha(readFileSync(new URL('../agent/bin/log_to_file_sync',import.meta.url))),loggerSha256);
});

test('parallel deployment reports successful and failed devices independently',async t=>{
  const digest=sha(readFileSync(new URL('../agent/wimap_agent.py',import.meta.url)));
  const base=await listen(t,createServer((req,res)=>res.end(JSON.stringify({ok:true,script_sha256:digest}))));
  const result=await deployFleet([
    {id:'online',ip:'127.0.0.1',username:'test',agent_port:Number(new URL(base).port)},
    {id:'invalid',ip:'invalid'}
  ]);
  assert.deepEqual(result.map(r=>[r.device_id,r.ok]),[['online',true],['invalid',false]]);
  assert.match(result[1].error,/IPv4/);
});

const rxBase={device_id:'rx1',sha256_ok:true,bytes_received:100,packet_count:97,truncated_tail_bytes:0,
  timeline_buckets:[{t_ms:0,packets:50},{t_ms:500,packets:47}]};

test('Python command and capture Popen retry only the sudo password challenge using a private helper',()=>{
  const source = [
    'import io, os, runpy, stat, sys, types',
    'from unittest.mock import Mock, patch',
    'if os.name == "nt": sys.modules["fcntl"] = types.ModuleType("fcntl")',
    'a=runpy.run_path("agent/wimap_agent.py")',
    'msg=b"sudo: a password is required"',
    'private=types.SimpleNamespace(st_uid=12,st_mode=stat.S_IFREG|0o700)',
    'with patch.dict(os.environ, SUDO_ASKPASS="/private/helper"), patch.object(os,"getuid",return_value=12,create=True), patch.object(os,"lstat",return_value=private):',
    '    assert a["askpass_retry"](1,msg.decode())',
    '    assert not a["askpass_retry"](1,"sudo: refused")',
    '    private.st_mode |= 4',
    '    assert not a["askpass_retry"](1,msg.decode())',
    '    private.st_mode -= 4',
    '    one,two=Mock(returncode=1),Mock(returncode=0)',
    '    one.communicate.return_value=(msg,None)',
    '    two.communicate.return_value=(b"ok",None)',
    '    with patch("subprocess.Popen",side_effect=[one,two]) as popen:',
    '        assert a["command"](["true"])=="ok"',
    '        assert [c[0][0][:2] for c in popen.call_args_list]==[["sudo","-n"],["sudo","-A"]]',
    '    one.stderr=io.BytesIO(msg); one.wait.return_value=1',
    '    with patch("subprocess.Popen",return_value=one) as popen, patch("subprocess.call",return_value=0) as call:',
    '        assert a["capture_child"](["test-collector"])==0',
    '        assert popen.call_args[0][0]==["sudo","-n","test-collector"]',
    '        call.assert_called_once_with(["sudo","-A","test-collector"])'
  ].join('\n');
  const result=spawnSync(process.env.PYTHON ?? (process.platform==='win32'?'python':'python3'),['-B','-c',source],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
});
const analyze=(rx=[rxBase],extra={})=>analyzeRun({expected_count:100,sample_rate_hz:100,duration_s:1,
  tx_result:{exit_code:0},rx_results:rx,...extra});
test('quality gates enforce integrity, TX completion, abort and the exact 95% cutoff',()=>{
  assert.equal(analyze().verdict,'valid');
  assert.equal(analyze([{...rxBase,packet_count:95}]).verdict,'valid');
  for(const bad of [{sha256_ok:false},{bytes_received:0},{truncated_tail_bytes:1}]) {
    assert.equal(analyze([{...rxBase,...bad}]).reasons[0].code,'integrity');
  }
  assert.equal(analyze([{...rxBase,packet_count:94}]).reasons[0].code,'low_packet_yield');
  assert.equal(analyze(undefined,{tx_result:{exit_code:9}}).reasons[0].code,'tx_incomplete');
  assert.equal(analyze(undefined,{aborted:true}).reasons[0].code,'aborted_by_user');
});
test('stall ignores pre/post roll and low-Hz buffer latency, imbalance uses median across RX',()=>{
  const rx={...rxBase,timeline_buckets:[{t_ms:1000,packets:10},{t_ms:1500,packets:8}],tx_window_ms:[1000,2000]};
  assert.equal(analyze([rx]).verdict,'valid');
  assert.equal(analyze([{...rx,tx_window_ms:[1000,5000]}],{sample_rate_hz:1}).verdict,'valid');
  const report=analyze([{...rx,tx_window_ms:[1000,5000]}]);
  assert.equal(report.reasons[0].code,'rx_stall');assert.deepEqual(report.reset_recommended_nodes,['rx1']);
  const imbalance=analyze([rxBase,{...rxBase,device_id:'rx2',packet_count:2},{...rxBase,device_id:'rx3'}]);
  assert(imbalance.reasons.some(r=>r.code==='rx_imbalance'&&r.node_id==='rx2'));
  assert.deepEqual(imbalance.reset_recommended_nodes,['rx2']);
});

function makeBfeeFrame(csi = [[50, 0], [50, 0], [50, 0]]) {
  const nrx = 3, ntx = 1, len = 192;
  const payload = Buffer.alloc(20 + len);
  payload.writeUInt32LE(1000, 0);
  payload.writeUInt16LE(1, 4);
  payload[8] = nrx;
  payload[9] = ntx;
  payload[10] = 45;
  payload[11] = 45;
  payload[12] = 45;
  payload.writeInt8(-92, 13);
  payload[14] = 30;
  payload[15] = (0 & 0x3) | ((1 & 0x3) << 2) | ((2 & 0x3) << 4);
  payload.writeUInt16LE(len, 16);
  payload.writeUInt16LE(0x4101, 18);
  const bitData = payload.subarray(20);
  const writeByte = (bitIndex, val) => {
    const u = val & 0xff, byteIdx = bitIndex >> 3, rem = bitIndex & 7;
    bitData[byteIdx] |= (u << rem) & 0xff;
    if (rem > 0) bitData[byteIdx + 1] |= u >> (8 - rem);
  };
  let bitIndex = 0;
  for (let sc = 0; sc < 30; sc++) {
    bitIndex += 3;
    for (let rx = 0; rx < 3; rx++) {
      writeByte(bitIndex, csi[rx][0]);
      writeByte(bitIndex + 8, csi[rx][1]);
      bitIndex += 16;
    }
  }
  const frame = Buffer.alloc(3 + payload.length);
  frame.writeUInt16BE(payload.length + 1, 0);
  frame[2] = 0xbb;
  payload.copy(frame, 3);
  return frame;
}

const repeatFrame = (frame, n) => {
  const out = Buffer.allocUnsafe(frame.length * n);
  for (let i = 0; i < n; i++) frame.copy(out, i * frame.length);
  return out;
};

async function fakeFleet(t) {
  const lab={nodes:[],timers:[],count:0,concurrent:new Set(),starts:[],stall:false,failReady:false,lowSnrNode:null};
  const goodFrame = makeBfeeFrame([[50, 0], [50, 0], [50, 0]]);
  const lowSnrFrame = makeBfeeFrame([[3, 0], [3, 0], [80, 0]]);
  t.after(()=>lab.timers.forEach(clearInterval));
  const script=sha(readFileSync(new URL('../agent/wimap_agent.py',import.meta.url)));
  async function handler(n,req,res) {
    const path=req.url.split('?')[0], chunks=[]; for await(const chunk of req)chunks.push(chunk);
    const body=chunks.length?JSON.parse(Buffer.concat(chunks)):{};
    const reply=(value,code=200)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
    n.calls.push(path);
    if(path==='/health')return reply({ok:true,script_sha256:script});
    if(path==='/status')return reply({phase:n.active?'recording':'idle',active_run:n.active});
    if(path==='/setup'||path==='/preflight')return reply({ok:true,verified_nic:{channel:64,width:'HT20',iface:n.id==='tx'?'mon0':'wlan0'}});
    if(path==='/logs')return reply({lines:[{event:'fixture'}]});
    if(path==='/start'){
      n.active={run_id:body.run_id,alive:true,exit_code:null};n.data=Buffer.alloc(0);
      if(body.role==='rx'){
        lab.concurrent.add(n.id);
        const deadline=Date.now()+1500;while(lab.concurrent.size<3 && Date.now()<deadline)await delay(5);
        return reply({ok:true,ready:lab.concurrent.size===3 && !(lab.failReady&&n.id==='rx2')});
      }
      lab.starts.push(lab.nodes.slice(1).map(r=>!!r.stream));
      const start=performance.now(), duration=body.count*body.delay_us/1000;let total=0;
      const timer=setInterval(()=>{
        if(!n.active){clearInterval(timer);return;}
        const goal=Math.min(body.count,Math.floor((performance.now()-start)/duration*body.count));
        const delta=goal-total;
        if(delta>0){
          const goodChunk=repeatFrame(goodFrame,delta);
          const lowChunk=lab.lowSnrNode ? repeatFrame(lowSnrFrame,delta) : null;
          for(const r of lab.nodes.slice(1)){
            if(!r.stream || (r.id==='rx2' && lab.stall && total>body.count*0.22))continue;
            const frames = r.id===lab.lowSnrNode ? lowChunk : goodChunk;
            r.stream.write(frames);r.data=Buffer.concat([r.data,frames]);
          }
        }
        total=goal;
        if(total===body.count){clearInterval(timer);n.active.alive=false;n.active.exit_code=0;}
      },50);
      lab.timers.push(timer);return reply({ok:true});
    }
    if(path.endsWith('/stream')) {
      res.writeHead(200,{'Content-Type':'application/octet-stream','Transfer-Encoding':'chunked'});
      res.flushHeaders();n.stream=res;return;
    }
    if(path==='/abort'){n.active=null;n.stream?.end();n.stream=null;return reply({ok:true,aborted:true});}
    if(path==='/stop'){
      if(n.failStop){n.failStop=false;return reply({ok:false,error:'agent timeout'},503);}
      n.active=null;n.stream?.end();n.stream=null;
      return reply(n.id==='tx'?{ok:true,exit_code:0}:{ok:true,exit_code:0,dat_path:'/captures/'+n.id+'.dat',
        dat_size:n.data.length,dat_sha256:sha(n.data),sidecars_ready:true});
    }
    if(path.endsWith('/sidecars')) return reply({timestamps_csv:'i,t\n',meta_json:'{}',dat_size:n.data.length,dat_sha256:sha(n.data)});
    if(path.endsWith('/cleanup'))return reply({ok:true});
    reply({ok:false,error:'Unknown endpoint'},404);
  }
  for(const id of ['tx','rx1','rx2','rx3']){
    const n={id,calls:[]};lab.nodes.push(n);
    const url=await listen(t,createServer((req,res)=>handler(n,req,res).catch(e=>res.destroy(e))));
    n.port=Number(new URL(url).port);
  }
  const f={...fleet,devices:lab.nodes.map(n=>({...fleet.devices[0],id:n.id,ip:'127.0.0.1',username:'test',agent_port:n.port}))};
  const p={...profile,index_range:[1,4],wifi:{...profile.wifi,tx_node:'tx',rx_nodes:['rx1','rx2','rx3'],
    rx_aliases:{rx1:'rx1',rx2:'rx2',rx3:'rx3'},duration_s:2.45,
    pre_roll_ms:30,post_roll_ms:30},analysis:{...profile.analysis,stall_zero_seconds:1}};
  const dir=temp(t);const opts={fleet:f,profile:p,storePath:join(dir,'state.json'),captureDir:join(dir,'captures'),pollMs:50};
  return {b:new Workbench(opts),opts,lab};
}
async function ready(b){for(const action of ['deploy','setup','preflight'])await b.command(action);}
async function waitFor(check){
  const end=Date.now()+8000;
  while(!check() && Date.now()<end)await delay(30);
  assert.ok(check(),'expected workbench state before timeout');
}

test('four concurrent HTTP agents gate TX on three streams, classify stalls, reset and archive retake',async t=>{
  const {b,opts,lab}=await fakeFleet(t);await ready(b);
  await b.command('start');await waitFor(()=>b.runs.length===1);
  const good=b.runs[0];assert.equal(good.verdict,'valid');assert.equal(good.artifacts.length,4);
  assert(good.artifacts.slice(1).every(a=>a.sha256_ok&&a.dat_sha256===sha(readFileSync(a.path))));
  assert(good.artifacts.slice(1).every(a=>a.antenna_snr && a.antenna_snr.usable_count>=2 && a.antenna_snr.frames_valid>0));
  lab.stall=true;await b.command('start');await waitFor(()=>b.runs.length===2);
  const bad=b.runs[0];assert.equal(bad.sample_index,2);assert.equal(bad.verdict,'invalid');
  assert(bad.auto_report.reasons.some(r=>r.code==='rx_stall' && r.node_id==='rx2'));
  assert(b.events.some(e=>e.source==='rx2'&&e.level==='warning'));
  assert.deepEqual(b.snapshot().retake_queue,[2]);assert.deepEqual(b.snapshot().pending_prompt.nodes,['rx2']);
  const setups=lab.nodes.map(n=>n.calls.filter(p=>p==='/setup').length);
  await b.resetRecommended();assert.equal(b.snapshot().pending_prompt,null);
  assert.deepEqual(lab.nodes.map((n,i)=>n.calls.filter(p=>p==='/setup').length-setups[i]),[0,0,1,0]);
  await b.command('preflight');b.controls().setMode('retake');lab.stall=false;
  await b.command('start');await waitFor(()=>b.runs.length===3);
  const retake=b.runs[0];assert.equal(retake.sample_index,2);assert.equal(retake.attempt,2);assert.equal(retake.verdict,'valid');
  assert.deepEqual(b.snapshot().retake_queue,[]);assert.equal(b.nextIndex(),null);
  const archived=join(retake.directory,'_attempts','attempt-01-invalid','manifest.json');
  assert.equal(read(archived).id,bad.id);assert.equal(read(join(retake.directory,'manifest.json')).id,retake.id);
  b.tagRun(bad.id,{verdict:'valid',note:'reviewed archive'});assert.equal(read(archived).auto_report.verdict,'invalid');
  assert.equal(read(archived).manual_override.note,'reviewed archive');
  assert.deepEqual(lab.starts,Array(3).fill([true,true,true]));
  const restored=new Workbench(opts);assert.equal(restored.runs.length,3);assert.equal(restored.snapshot().capture_mode,'retake');
});

test('low antenna SNR marks run invalid with low_antenna_snr without recommending NIC reset',async t=>{
  const {b,lab}=await fakeFleet(t);
  b.plan.wifi.duration_s=0.3;
  await ready(b);
  lab.lowSnrNode='rx3';
  await b.command('start');await waitFor(()=>b.runs.length===1);
  const run=b.runs[0];
  assert.equal(run.verdict,'invalid');
  const reason=run.auto_report.reasons.find(r=>r.code==='low_antenna_snr');
  assert.ok(reason,'expected low_antenna_snr reason');
  assert.equal(reason.node_id,'rx3');
  assert.equal(reason.metrics.usable_count,1);
  assert.deepEqual(run.auto_report.reset_recommended_nodes,[]);
  assert.equal(b.snapshot().pending_prompt,null);
  const snap=b.snapshot();
  const rx3Yield=snap.history[0].rx_yields.find(y=>y.node_id==='rx3');
  assert.equal(rx3Yield.antenna_snr.usable_count,1);
  assert.equal(snap.devices.find(d=>d.id==='rx3').last_sample.antenna_snr.usable_count,1);
});

test('failed RX arming releases sample, stop retry targets one node, and a manual abort persists invalid',async t=>{
  const {b,lab}=await fakeFleet(t);await ready(b);lab.failReady=true;
  await assert.rejects(b.command('start'),/start failed/);
  assert.equal(b.phase,'configured');assert.deepEqual(lab.starts,[]);assert.equal(b.nextIndex(),1);
  lab.failReady=false;await b.command('preflight');await b.command('start');
  assert.equal(b.active.attempt,2);
  lab.nodes[2].failStop=true;await assert.rejects(b.command('abort'),/Retry stop/);
  const stops=lab.nodes.map(n=>n.calls.filter(p=>p==='/stop').length);
  await b.command('stop');assert.deepEqual(lab.nodes.map((n,i)=>n.calls.filter(p=>p==='/stop').length-stops[i]),[0,0,1,0]);
  assert(b.runs[0].auto_report.reasons.some(r=>r.code==='aborted_by_user'));
});

test('startup detects and clears a live agent run, and abort during RX pre-roll releases the index',async t=>{
  const {b,lab}=await fakeFleet(t);
  lab.nodes[2].active={run_id:'orphan-id',alive:true};
  assert.equal((await b.detectOrphans())[0].device_id,'rx2');
  await assert.rejects(b.command('deploy'),/residual/);
  await b.clearOrphans();assert.equal(lab.nodes[2].active,null);
  b.plan.wifi.pre_roll_ms=3000;
  await ready(b);
  const started=b.command('start');
  await waitFor(()=>lab.nodes.slice(1).every(n=>n.stream));
  await b.command('abort');await started;
  assert.equal(b.phase,'configured');assert.equal(b.nextIndex(),1);
  assert.deepEqual(lab.starts,[]);assert.equal(b.runs.length,0);
});

test('configuration, device, capture, tagging and orphan HTTP endpoints protect every mutating verb',async t=>{
  const dir=temp(t);cpSync(new URL('../configs/',import.meta.url),dir,{recursive:true});
  const b=new Workbench({configDir:dir,storePath:join(dir,'state.json'),captureDir:join(dir,'captures')});
  const base=await listen(t,createWorkbenchServer(b));
  const call=(path,method='GET',data,headers={})=>fetch(base+'/api/'+path,{method,headers,body:data===undefined?undefined:JSON.stringify(data)});
  for(const [path,method] of [['profiles/mock-demo','PUT'],['runs/x/tag','PATCH'],['prompt/dismiss','POST'],['profiles/x','DELETE']]){
    assert.equal((await call(path,method,{}, {Origin:'https://untrusted.invalid'})).status,403);
  }
  const f=await (await call('fleet')).json();assert.equal((await call('fleet','PUT',f)).status,200);
  const all=await (await call('profiles')).json(),p={...all.find(p=>p.mode==='mock'),profile_id:'short'};
  p.wifi.duration_s=0.05;p.wifi.pre_roll_ms=1;p.wifi.post_roll_ms=1;
  assert.equal((await call('profiles','POST',p)).status,200);
  assert.equal((await call('profiles/short','PUT',{...p,scenario:'Updated'})).status,200);
  assert.equal((await call('profiles/short/select','POST')).status,200);
  for(const action of ['deploy','setup','preflight','start']) assert.equal((await call('commands/'+action,'POST')).status,200);
  await waitFor(()=>b.runs.length===1);
  const id=b.runs[0].id;const tagged=await(await call('runs/'+id+'/tag','PATCH',{verdict:'invalid',note:'retake'})).json();
  assert.equal(tagged.manual_override.note,'retake');assert.equal(tagged.auto_report.verdict,'valid');
  assert.equal((await(await call('capture-mode','POST',{mode:'retake'})).json()).next_index,1);
  for(const path of ['devices/wifi-14/reset-nic','devices/reset-recommended','devices/reset-all-rx','prompt/dismiss','orphans/clear'])
    assert.equal((await call(path,'POST')).status,200,path);
  assert.deepEqual(await(await call('devices/wifi-13/logs?lines=8')).json(),{lines:[]});
  assert.equal((await call('profiles/mock-demo/select','POST')).status,200);
  assert.equal((await call('profiles/short','DELETE')).status,200);
  assert.equal(existsSync(join(dir,'profiles','short.json')),false);
});
