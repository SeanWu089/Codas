import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {hostRuntime,attachRuntime} from '../runtime-session.mjs';
const secret=()=>randomBytes(32).toString('hex');
const eventually=async fn=>{for(let i=0;i<100;i++){if(fn())return;await sleep(20);}assert.ok(fn(),'condition not observed');};
function fixture(){
  const code=`const rl=require('node:readline').createInterface({input:process.stdin});let started=false;const send=v=>console.log(JSON.stringify(v));rl.on('line',line=>{const m=JSON.parse(line);if(m.type==='start'){started=true;send({type:'state',value:'reconnecting'});send({type:'coreCandidate',value:{mode:'dce',coreEpoch:7,coreRole:'core',coreRunning:true,candidateRunning:true,executionEnabled:true}});}if(m.type==='stop')process.exit(0);});setInterval(()=>{if(started)send({type:'coreCandidate',value:{mode:'dce',coreEpoch:7,coreRole:'core',coreRunning:true,candidateRunning:true,executionEnabled:true}});},50);`;
  const child=spawn(process.execPath,['-e',code],{stdio:['pipe','pipe','ignore']});let exits=0;child.on('exit',()=>exits++);
  const input=createInterface({input:child.stdout});const commands=[];
  return {child,commands,get exits(){return exits;},worker:{pid:child.pid,onMessage:fn=>input.on('line',line=>fn(JSON.parse(line))),onExit:fn=>child.once('exit',fn),send:v=>{commands.push(v.type);child.stdin.write(JSON.stringify(v)+'\n');}}};
}
test('authenticated renderer restart reattaches same worker, epoch and session; explicit stop alone exits',async t=>{
  const f=fixture(),key=secret();const h=await hostRuntime({worker:f.worker,secret:key});t.after(()=>{if(!f.exits)f.child.kill();h.close();});
  await assert.rejects(attachRuntime({port:h.port,secret:secret()}),/RUNTIME_ATTACH_FAILED/);
  const first=[];let c=await attachRuntime({port:h.port,secret:key,onEvent:e=>first.push(e)});
  assert.equal(c.started,false);c.send({type:'start',localConsent:false,authorizationMode:'session-v1'});await sleep(40);assert.deepEqual(f.commands,[]);
  c.send({type:'start',localConsent:true,authorizationMode:'session-v1'});await eventually(()=>first.some(e=>e.type==='coreCandidate'));const pid=c.pid;c.detach();await sleep(120);assert.equal(f.exits,0);
  for(let i=0;i<3;i++){
    const events=[];c=await attachRuntime({port:h.port,secret:key,onEvent:e=>events.push(e)});assert.equal(c.pid,pid);assert.equal(c.started,true);await eventually(()=>events.some(e=>e.type==='coreCandidate'&&e.value.coreEpoch===7));c.send({type:'start',localConsent:true,authorizationMode:'session-v1'});if(i!==2)c.detach();
  }
  assert.deepEqual(f.commands,['start']);c.send({type:'stop'});await eventually(()=>f.exits===1);assert.deepEqual(f.commands,['start','stop']);
});
test('stale Core snapshots are not replayed to a new renderer',async t=>{
  let now=0,listener,exit;const commands=[];const worker={pid:123,onMessage:f=>listener=f,onExit:f=>exit=f,send:m=>commands.push(m.type)};
  const key=secret(),h=await hostRuntime({worker,secret:key,clock:()=>now});t.after(()=>{exit();h.close();});
  const first=await attachRuntime({port:h.port,secret:key});listener({type:'state',value:'reconnecting'});listener({type:'coreCandidate',value:{coreRole:'core',coreEpoch:8}});first.detach();now=4000;
  const events=[];const second=await attachRuntime({port:h.port,secret:key,onEvent:e=>events.push(e)});await eventually(()=>events.some(e=>e.type==='state'));assert.ok(!events.some(e=>e.type==='coreCandidate'));second.detach();assert.deepEqual(commands,[]);
});


test('early stopped state is not a verified process exit; shutdown error fails closed',async t=>{
  let listener,exit;const key=secret();const commands=[];
  const h=await hostRuntime({secret:key,worker:{pid:456,onMessage:f=>listener=f,onExit:f=>exit=f,send:m=>commands.push(m.type)}});
  t.after(()=>h.close());const events=[];
  const c=await attachRuntime({port:h.port,secret:key,onEvent:e=>events.push(e)});
  c.send({type:'stop'});await eventually(()=>commands.includes('stop'));
  listener({type:'state',value:'stopped'});await eventually(()=>events.some(e=>e.type==='state'));
  assert.ok(!events.some(e=>e.type==='runtimeHostExited'));
  listener({type:'error',code:'DCE_STOP_UNVERIFIED'});exit(0);
  await eventually(()=>events.some(e=>e.type==='runtimeHostExited'));
  assert.equal(events.find(e=>e.type==='runtimeHostExited').verified,false);
});

test('runtime layout refuses absent or cross-channel package metadata',async t=>{
  const {mkdtemp,copyFile,writeFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {pathToFileURL}=await import('node:url');
  const dir=await mkdtemp(join(tmpdir(),'codas-dual-layout-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const modulePath=join(dir,'runtime-session.mjs');
  await copyFile(new URL('../runtime-session.mjs',import.meta.url),modulePath);
  const {runtimeLayout}=await import(pathToFileURL(modulePath).href);
  await assert.rejects(runtimeLayout(),{code:'ENOENT'});
  const save=(dceStandalone,backendPort)=>writeFile(join(dir,'release-manifest.json'),JSON.stringify({dceStandalone,backendPort}));
  for(const [channel,port] of [[true,29676],[false,29776],[undefined,29676]]){
    await save(channel,port);
    await assert.rejects(runtimeLayout(),/RUNTIME_LAYOUT_MISMATCH/);
  }
  await save(false,29676);const agent=await runtimeLayout();
  await save(true,29776);const dce=await runtimeLayout();
  for(const key of ['port','folder','stateFolder'])assert.notEqual(agent[key],dce[key]);
});
