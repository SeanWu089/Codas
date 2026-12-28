import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {windowsGatewayClock} from '../dce-gateway-clock.mjs';
import {tpnTarget} from '../../../../src/tpn-target.js';

function fixture({offset=2100,phase=385,rtt=250}={}){
  let elapsed=0,delta=offset,error=0,attempts=0;
  const server=()=>1800000000000+phase+elapsed;
  const wall=()=>server()+delta;
  const advance=n=>{elapsed+=n;};
  const sample=async()=>{
    attempts++;advance(rtt/2);
    const date=Math.floor(server()/1000)*1000;
    advance(rtt/2);
    if(error==='offline')throw Error('unavailable');
    return date+(typeof error==='function'?error(attempts):error);
  };
  const clock=windowsGatewayClock({sample,tick:()=>elapsed,wall,pause:async n=>advance(n)});
  return {clock,wall,server,advance,change:n=>{delta+=n},fault:x=>{error=x},calls:()=>attempts};
}
test('stay conservative across gateway Date truncation, delay and signed clock offsets',async()=>{
  for(const phase of [0,70,300,640,950])for(const offset of [-5700,0,2100,12200])for(const rtt of [75,242,301,410]){
    const {clock,server}=fixture({phase,offset,rtt});
    assert.equal(await clock.refresh(),true,JSON.stringify({phase,offset,rtt}));
    assert.ok(clock.now()>=server()&&clock.now()-server()<=850);
    assert.equal(clock.ready(),true);
  }
});
test('uncertain time, conflicting samples and a large skew fail closed',async()=>{
  for(const fault of [NaN,30001,60000,n=>n%2?0:5000,'offline']){
    const f=fixture();f.fault(fault);
    assert.equal(await f.clock.refresh(),false);
    assert.equal(f.clock.ready(),false);
    assert.throws(f.clock.now,/DCE_CLOCK_UNVERIFIED/);
  }
  for(const rtt of [1500,980]){
    assert.equal(await fixture({rtt}).clock.refresh(),false);
  }
});
test('coalesce reads, expire stale sessions, throttle errors and recover after wake',async()=>{
  const f=fixture(),{clock}=f;
  const a=clock.refresh();assert.equal(a,clock.refresh());assert.equal(await a,true);
  const first=clock.now(),n=f.calls();
  assert.equal(await clock.refresh(),true);assert.equal(f.calls(),n);
  f.change(-2200);
  assert.equal(clock.ready(),false);assert.equal(await clock.refresh(),true);
  assert.ok(clock.now()>=first);
  f.advance(241000);f.fault('offline');
  assert.equal(await clock.refresh(),true);
  const failed=f.calls();
  await clock.refresh();assert.equal(f.calls(),failed);
  f.advance(700000);assert.equal(clock.ready(),false);
  f.fault(0);assert.equal(await clock.refresh(),true);
});
test('actual direct receiver refuses a fast Windows host, opens after sync and still rejects stale, duplicate and delayed starts',async()=>{
  const f=fixture();
  let calls=0,cost=470;
  const payload={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'open_workspace',arguments:{path:'C:\\Fixture',mode:'checkout'}}};
  function receiver(clock){
    return tpnTarget({node:'test',clock,live:()=>true,authorize:async()=>true,observe:async()=>{},
      prepare:async()=>{f.advance(cost);return async()=>{calls++;return {jsonrpc:'2.0',id:1,result:{}};}}});
  }
  const frame=(t,age)=>({type:'tpn-call',session:JSON.parse(t.join).session,node:'test',id:randomUUID(),digest:'test',issued:f.server()-age,payload});
  const before=receiver(f.wall);
  assert.equal(JSON.parse(await before.receive(frame(before,130))).denied,true);
  assert.equal(await f.clock.refresh(),true);
  const after=receiver(f.clock.now),live=frame(after,130);
  assert.ok(JSON.parse(await after.receive(live)).reply);
  assert.equal(await after.receive(live),undefined);
  assert.equal(JSON.parse(await after.receive(frame(after,2000))).denied,true);
  cost=2100;
  assert.equal(JSON.parse(await after.receive(frame(after,50))).denied,true);
  assert.equal(calls,1);
});
