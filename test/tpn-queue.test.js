import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setImmediate as tick} from 'node:timers/promises';
import {tpnBroker} from '../src/tpn-broker.js';
import {tpnTarget} from '../src/tpn-target.js';
import {handoffToolError} from '../deploy/cloudflare-dce/handoff.js';

function fixture(){
  let now=1800000000000,epoch=4,digest='a'.repeat(64),bound=true;
  const clock=()=>now,block=Promise.withResolvers(),entered=Promise.withResolvers();
  const executed=[],sent=[],receipts=[],reservations=[],sockets=new Map(),seen=new Set();
  const journal={
    lookup:()=>bound?{node:'P',digest:'a'.repeat(64)}:null,bind:()=>true,
    async reserve(actor,op,node,dig,call,key){
      const id=actor+'/'+(key??op);
      if(seen.has(id))return {error:'operation_reserved'};
      seen.add(id);reservations.push(call.name);
      return {finish:state=>receipts.push(state)};
    }
  };
  const broker=tpnBroker({clock,journal,core:()=>({nodeId:'core',epoch}),
    socketFor:n=>sockets.get(n),grantFor:()=>digest});
  for(const node of ['P','Q']){
    let attachment={nodeId:node};
    const target=tpnTarget({node,desktop:true,clock,live:()=>true,
      authorize:p=>p.params.arguments.path!=='/denied',observe:()=>{},
      prepare:rpc=>async()=>{
        const {name,arguments:args}=rpc.params;
        const label=args.cmd??args.path;
        executed.push(label);
        if(label==='hold'){entered.resolve();await block.promise;}
        const sc=name==='open_workspace'?{workspace_id:'fixture-'+node}:{result:label,exit_code:0};
        return {jsonrpc:'2.0',id:rpc.id,result:{content:[],structuredContent:{...sc,tpn_queue_ms:-1}}};
      }});
    const socket={deserializeAttachment:()=>attachment,serializeAttachment:a=>{attachment=a;},
      send:async raw=>{
        const frame=JSON.parse(raw);sent.push(frame);
        const result=await target.receive(frame);
        if(result)broker.receive(socket,JSON.parse(result));
      }};
    sockets.set(node,socket);
    broker.receive(socket,JSON.parse(target.join));
  }
  function call(label,{id=randomUUID(),node='P',signal,auth='a',check,operation,files=false}={}){
    const wid=operation?'fixture':'tpn_fixture';
    const [name,args]=files?['read',{workspace_id:wid,path:'a',additional_files:[{path:'b'}]}]:
      label.startsWith('/')?['open_workspace',{device_id:node,path:label,mode:'checkout'}]:
      ['exec_command',{workspace_id:wid,cmd:label}];
    return broker.probe(new Request('https://example.test/',{method:'POST',signal,
      headers:{authorization:'Bearer fixture','x-tpn-affinity':auth.repeat(64),
        ...(operation?{'x-codas-operation':operation}:{})},
      body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}})}),
      ()=>assert.fail('unexpected relay'),!operation,check);
  }
  const socket=sockets.get('P');
  return {call,executed,sent,reservations,receipts,entered:entered.promise,release:block.resolve,
    advance:ms=>{now+=ms;},revoke:()=>{digest=null;},unbind:()=>{bound=false;},handoff:()=>{epoch++;},
    close:()=>broker.close(socket),replace:()=>socket.serializeAttachment({...socket.deserializeAttachment(),tpnSession:randomUUID()})};
}
const content=async r=>(await r.json()).result.structuredContent;
async function busy(t){
  const f=fixture();
  const first=f.call('hold');
  t.after(()=>f.release());
  await f.entered;
  return {...f,first};
}
test('slow script, another connector checkout and desktop command get fresh FIFO frames on one target',async t=>{
  const f=await busy(t);
  const checks=[];
  const second=f.call('/fixture',{auth:'b',check:()=>{checks.push('plugin');}});
  // Queue order starts after request parsing, independently for each client.
  await tick();
  const third=f.call('desktop',{operation:'1800000000000.'+randomUUID(),check:()=>{checks.push('desktop');}});
  await tick();
  const other=await f.call('/parallel',{node:'Q'});
  assert.equal(other.status,200);
  assert.deepEqual(f.executed,['hold','/parallel']);
  f.advance(7100);f.release();
  const all=await Promise.all([f.first,second,third]);
  assert.deepEqual(all.map(r=>r.status),[200,200,200]);
  assert.deepEqual(f.executed,['hold','/parallel','/fixture','desktop']);
  assert.deepEqual(checks,['plugin','desktop']);
  assert.equal((await content(all[0])).tpn_queue_ms,0);
  assert.equal((await content(all[1])).tpn_queue_ms,7100);
  assert.equal(f.sent[2].issued,f.sent[0].issued+7100);
  assert.deepEqual(f.receipts,Array(4).fill('completed'));
});
test('a duplicate waiting RPC cannot run twice or block the next operation',async t=>{
  const f=await busy(t),id=randomUUID();
  const a=f.call('once',{id}),b=f.call('once',{id}),c=f.call('next');
  await tick();f.release();
  assert.deepEqual((await Promise.all([f.first,a,b,c])).map(r=>r.status),[200,200,409,200]);
  assert.deepEqual(f.executed,['hold','once','next']);
});
for(const action of ['close','revoke','unbind','handoff','replace','abort','expired','oauth','duringCheck']){
  test('never dispatch a queued command after '+action,async t=>{
    const f=await busy(t),ac=new AbortController();
    const wait=f.call('queued',{signal:ac.signal,check:async()=>{
      if(action==='oauth')return Response.json({error:'invalid_token'},{status:401});
      if(action==='duringCheck')f.revoke();
    }});
    await tick();
    if(action==='abort')ac.abort();
    else if(action==='expired')f.advance(15001);
    else if(action!=='oauth'&&action!=='duringCheck')f[action]();
    if(['close','abort'].includes(action))assert.ok((await wait).status>=400);
    f.release();
    await f.first;
    const result=await wait;
    assert.ok(result.status>=400);
    if(action==='oauth')assert.equal(result.status,401);
    assert.equal(f.sent.length,1);
    assert.equal(f.reservations.length,1);
    assert.deepEqual(f.executed,['hold']);
  });
}
test('queue capacity never reports a permission denial, true denials still do',async t=>{
  const f=await busy(t);
  const waiting=Array.from({length:8},(_,i)=>f.call('job'+i));
  await tick();
  const full=await f.call('overflow');
  assert.equal(full.status,503);
  const error=await content(handoffToolError({id:1},full));
  assert.equal(error.dce_reason,'DCE_TARGET_BUSY');
  assert.equal(error.dispatched,false);
  assert.equal(f.reservations.length,1);
  f.release();await f.first;
  assert.ok((await Promise.all(waiting)).every(r=>r.ok));
  assert.equal((await f.call('/denied')).status,403);
  assert.equal((await f.call('after')).status,200);
  assert.equal(f.executed.includes('overflow'),false);
});
test('older single-read receiver keeps the entire group together and rechecks before returning',async t=>{
  const f=await busy(t);
  let checks=0;
  const files=f.call('files',{files:true,check:async()=>{checks++;}});
  const later=f.call('after');
  await tick();f.advance(3200);f.release();await f.first;
  const group=await files;
  assert.equal(group.status,200);
  assert.equal((await content(group)).tpn_queue_ms,3200);
  assert.equal((await later).status,200);
  assert.equal(checks,2);
  assert.deepEqual(f.executed,['hold','a','b','after']);
});

test('a timer can expire a waiter before the active command returns, then the lane is reusable',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=await busy(t);
  const queued=f.call('expired');
  await tick();
  t.mock.timers.tick(15000);
  const timeout=await queued;
  assert.equal(timeout.status,503);
  assert.equal(timeout.headers.get('x-dce-not-sent'),'target_busy');
  const after=f.call('after');
  await tick();f.release();
  assert.equal((await f.first).status,200);
  assert.equal((await after).status,200);
  assert.deepEqual(f.executed,['hold','after']);
});
test('a dropped online check cannot leak a turn or send the waiting command',async t=>{
  const f=await busy(t);
  const dropped=f.call('dropped',{check:async()=>{throw Error('unavailable');}});
  const after=f.call('after');
  await tick();f.release();await f.first;
  await assert.rejects(dropped,/unavailable/);
  assert.equal((await after).status,200);
  assert.deepEqual(f.executed,['hold','after']);
});

test('the remaining queue budget bounds a stalled online check without blocking the next request',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=await busy(t);
  const checking=Promise.withResolvers();
  const stalled=f.call('stalled',{check:()=>{checking.resolve();return new Promise(()=>{});}});
  await tick();f.advance(12000);f.release();
  await f.first;await checking.promise;
  const later=f.call('later');
  await tick();t.mock.timers.tick(3000);
  assert.equal((await stalled).status,503);
  assert.equal((await later).status,200);
  assert.deepEqual(f.executed,['hold','later']);
});
