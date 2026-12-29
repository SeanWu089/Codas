import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setImmediate as tick} from 'node:timers/promises';
import {tpnBroker} from '../src/tpn-broker.js';
import {tpnTarget} from '../src/tpn-target.js';

// The Windows clock estimates a conservative upper bound. Delivery 1200 ms,
// two local checks at 220 ms and a 400 ms upper margin reach 2040 ms.
function fixture(o={}){
  let now=1800000000000,epoch=1,attached={nodeId:'P'},active=true,bound=true,grant='a'.repeat(64);
  const clock=()=>now,advance=ms=>{now+=ms;},cancel=new AbortController();
  const down=[],up=[],starts=[],receipts=[],seen=new Set();
  const count={check:0,prepare:0,authorize:0,reserve:0,observe:0};
  const journal={
    lookup:()=>bound?{node:'P',digest:'a'.repeat(64)}:null,bind:()=>true,
    async reserve(actor,operation,node,digest,call,key){
      count.reserve++;
      if(seen.has(key||operation))return {error:'operation_reserved'};
      seen.add(key||operation);
      return {finish:state=>receipts.push(state)};
    }
  };
  const broker=tpnBroker({clock,journal,core:()=>({nodeId:'core',epoch}),
    socketFor:n=>n==='P'?socket:null,grantFor:()=>grant});
  const target=tpnTarget({node:'P',desktop:true,multipleReads:true,clock:()=>now+(o.offset??400),
    live:()=>active,authorize:async()=>{
      const n=++count.authorize;
      advance(o.cost??220);
      if(n===o.disconnectAt)active=false;
      return n!==o.refuseAt;
    },
    prepare:async rpc=>{
      const n=++count.prepare;
      if(n===o.noBackendAt)return null;
      return async()=>{
        starts.push({n,name:rpc.params.name,at:now});
        advance(o.work??0);
        if(o.lost)throw Error('no reply');
        return {jsonrpc:'2.0',id:rpc.id,result:{content:[],structuredContent:
          rpc.params.name==='open_workspace'?{workspace_id:'fixture'}:{result:'ok',exit_code:0}}};
      };
    },observe:()=>{count.observe++;}});
  const control=raw=>{
    const ask=JSON.parse(raw);up.push(ask);
    if(o.onAsk)return o.onAsk(ask,api);
    void broker.receive(socket,ask);
  };
  async function deliver(frame){
    const raw=await target.receive(frame,control);
    if(raw){
      const reply=JSON.parse(raw);
      up.push(reply);await broker.receive(socket,reply);
    }
  }
  const socket={deserializeAttachment:()=>attached,serializeAttachment:a=>{attached=a;},
    send:raw=>{
      const frame=JSON.parse(raw);down.push(frame);
      if(frame.type==='tpn-call')advance(o.delay??1200);
      else{
        advance(o.answerDelay??60);
        if(o.onAnswer)return o.onAnswer(frame,api);
      }
      void deliver(frame);
    }};
  const join=JSON.parse(target.join);
  if(o.legacy)delete join.admissionRefresh;
  broker.receive(socket,join);
  async function check(){
    count.check++;
    return o.check?o.check(api):null;
  }
  const call=(name='exec_command',id=randomUUID(),overrides={})=>{
    const args=name==='open_workspace'?{device_id:'P',path:'/fixture',mode:'checkout'}:
      {workspace_id:'tpn_fixture',...({
        exec_command:{cmd:'echo done'},
        write_stdin:{session_id:3,chars:''},
        read:{path:'one'},apply_patch:{patch:'fixture'}
      })[name]};
    const req=new Request('https://example.test/',{method:'POST',signal:cancel.signal,
      headers:{authorization:'Bearer fixture','x-tpn-affinity':'b'.repeat(64)},
      body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:{...args,...overrides}}})});
    return broker.probe(req,()=>assert.fail('unexpected relay'),true,o.unchecked?undefined:check);
  };
  const api={target,broker,socket,count,call,advance,deliver,down,up,starts,receipts,
    disconnect:()=>{active=false;},revoke:()=>{grant=null;},unbind:()=>{bound=false;},
    abort:()=>cancel.abort(),handoff:()=>{epoch++;},close:()=>broker.close(socket),
    replace:()=>{attached={...attached,tpnSession:randomUUID()};}};
  return api;
}
test('a normal command keeps one frame, one reservation and the two local authorization checks',async()=>{
  const f=fixture({delay:100});
  assert.equal((await f.call()).status,200);
  assert.deepEqual(f.down.map(x=>x.type),['tpn-call']);
  assert.deepEqual(f.up.map(x=>x.type),['tpn-result']);
  assert.deepEqual(f.count,{check:0,prepare:1,authorize:2,reserve:1,observe:1});
  assert.equal(f.starts.length,1);
});
test('a pre-upgrade target still declines a frame which expires during admission',async()=>{
  const f=fixture({legacy:true});
  assert.equal((await f.call()).status,403);
  assert.equal(f.count.authorize,2);
  assert.equal(f.count.check,0);
  assert.equal(f.starts.length,0);
  assert.deepEqual(f.receipts,['denied']);
});
for(const name of ['open_workspace','exec_command','write_stdin']){
  test(name+' completes one already delivered request after an online refresh, without resending the operation',async()=>{
    const f=fixture(),id=randomUUID();
    const response=await f.call(name,id);
    assert.equal(response.status,200);
    const sc=(await response.json()).result.structuredContent;
    assert.equal(sc.tpn_route,'direct');
    assert.equal(sc.tpn_admission_refresh,1);
    assert.deepEqual(f.starts.map(x=>x.n),[2]);
    assert.deepEqual(f.count,{check:1,prepare:2,authorize:4,reserve:1,observe:1});
    assert.deepEqual(f.down.map(x=>x.type),['tpn-call','tpn-refreshed']);
    assert.deepEqual(f.up.map(x=>x.type),['tpn-refresh','tpn-result']);
    for(const frame of [f.down[1],f.up[0]]){
      assert.equal('payload' in frame,false);
      assert.equal(JSON.stringify(frame).includes('fixture'),false);
      for(const k of ['session','operation','node','id'])assert.equal(frame[k],f.down[0][k]);
    }
    assert.equal(f.up[0].challenge,f.down[1].challenge);
    assert.deepEqual(f.receipts,['completed']);
    assert.equal((await f.call(name,id)).status,409);
    assert.equal(await f.target.receive(f.down[0]),undefined);
    assert.equal(await f.target.receive(f.down[1]),undefined);
    assert.equal(f.starts.length,1);
  });
}

test('an expired, future, disconnected, locally denied or unprepared request never gets a confirmation',async()=>{
  for(const opts of [{delay:1600},{delay:6000},{offset:-700,delay:0},{disconnectAt:1},
    {refuseAt:1},{refuseAt:2},{noBackendAt:1},{unchecked:true},{cost:4500}]){
    const f=fixture(opts),response=await f.call();
    assert.equal(response.status,403,JSON.stringify(opts));
    assert.equal(f.starts.length,0);
    assert.equal(f.count.check,0);
    assert.equal(f.down.length,1);
    assert.equal(f.up.length,1);
  }
});
test('the private diagnostic only contains predefined admission classifications',async()=>{
  for(const [opts,reason] of [[{delay:1700},'arrival'],[{refuseAt:1},'policy'],
    [{noBackendAt:1},'backend'],[{cost:1150},'expired']]){
    const f=fixture(opts),answer=await f.call();
    assert.equal(answer.status,403);
    assert.equal(answer.headers.get('x-tpn-admission'),reason);
    assert.deepEqual(await answer.json(),{error:'tpn_denied'});
  }
});
test('a fresh decision repeats preparation and both consent checks, and also has a two-second window',async()=>{
  for(const opts of [{refuseAt:3},{refuseAt:4},{noBackendAt:2},{disconnectAt:3},
    {cost:1150},{answerDelay:2600},{answerDelay:1550}]){
    const f=fixture(opts),response=await f.call();
    assert.equal(response.status,403,JSON.stringify(opts));
    assert.equal(f.count.check,1);
    assert.equal(f.count.reserve,1);
    assert.equal(f.starts.length,0);
    assert.deepEqual(f.receipts,['denied']);
    assert.equal(f.down.length,2);
  }
});
test('an online check cannot switch owner, grant, binding, target, session or epoch',async()=>{
  for(const what of ['abort','unbind','disconnect','revoke','replace','handoff','close','expiry','reject','error','invalid']){
    const f=fixture({check:api=>{
      if(what==='expiry')api.advance(4000);
      else if(what==='reject')return new Response(null,{status:403});
      else if(what==='invalid')return new Response(null,{status:401});
      else if(what==='error')throw Error('grant unavailable');
      else api[what]();
    }});
    const reply=await f.call();
    assert.ok([401,403,502,503].includes(reply.status),what);
    if(what==='invalid')assert.equal(reply.status,401);
    assert.equal(f.count.check,1,what);
    assert.equal(f.starts.length,0);
    assert.equal(f.receipts.length,1);
    // Only the local receiver can observe a loss of local consent.
    if(what==='disconnect')assert.equal(f.count.authorize,2);
    else assert.ok(!f.down.slice(1).some(x=>x.denied===false),what);
  }
});
test('a busy target keeps its slot; repeated challenges cannot reserve, confirm or start twice',async()=>{
  const hold=Promise.withResolvers(),entered=Promise.withResolvers();
  const f=fixture({check:async api=>{
    if(api.count.check===1){entered.resolve();await hold.promise;}
    return null;
  }});
  const first=f.call();
  await entered.promise;
  const frame=f.down[0],ask=f.up[0];
  assert.equal(await f.target.receive(frame),undefined);
  const busy=JSON.parse(await f.target.receive({...frame,id:randomUUID(),issued:frame.issued+1600}));
  assert.equal(busy.reason,'busy');
  for(const data of [ask,{...ask,challenge:randomUUID()},{...ask,operation:randomUUID()}])
    await f.broker.receive(f.socket,data);
  const second=f.call();
  await tick();
  assert.equal(f.count.reserve,1);
  assert.equal(f.down.length,1);
  assert.equal(f.count.check,1);
  hold.resolve();
  assert.deepEqual((await Promise.all([first,second])).map(r=>r.status),[200,200]);
  assert.deepEqual(f.down.map(x=>x.type),['tpn-call','tpn-refreshed','tpn-call','tpn-refreshed']);
  assert.equal(f.starts.length,2);
  assert.equal(f.count.reserve,2);
  assert.equal(f.count.check,3); // Two refreshes and the queued grant check.
});
test('misrouted, stale and duplicate control messages cannot replace the pending decision',async()=>{
  const f=fixture({onAsk:async (ask,a)=>{
    await a.broker.receive({...a.socket},ask);
    for(const field of ['node','id','session','operation','challenge','issued'])
      await a.broker.receive(a.socket,{...ask,[field]:'invalid'});
    await a.broker.receive(a.socket,ask);
  },onAnswer:async (answer,a)=>{
    for(const field of ['node','id','session','operation','challenge'])
      await a.deliver({...answer,[field]:'invalid'});
    await a.deliver(answer);
    await a.deliver(answer);
  }});
  assert.equal((await f.call()).status,200);
  assert.equal(f.count.check,1);
  assert.equal(f.starts.length,1);
  assert.equal(f.down.length,2);
});
test('a refresh cannot change the original command or supply stale authorization',async()=>{
  for(const change of [x=>({issued:x.previous}),x=>({issued:x.issued+1100}),x=>({previous:x.previous+1}),
    ()=>({denied:true}),()=>({denied:undefined}),()=>({issued:null})]){
    const f=fixture({onAnswer:(x,a)=>void a.deliver({...x,...change(x)})});
    assert.equal((await f.call()).status,403);
    assert.equal(f.starts.length,0);
  }
});
test('no refresh for patches, worktree creation, reads, interactive input or terminal resize',async()=>{
  for(const [name,extra] of [['apply_patch'],['read'],['open_workspace',{mode:'worktree'}],
    ['write_stdin',{chars:'x'}],['write_stdin',{columns:80}]]){
    const f=fixture(),answer=await f.call(name,randomUUID(),extra);
    assert.equal(answer.status,403,name);
    assert.equal(f.count.check,0);
    assert.equal(f.starts.length,0);
    assert.equal(f.down.length,1);
    assert.equal(f.down[0].admissionRefresh,undefined);
  }
});
test('slow execution and lost results are never grounds to re-authorize or dispatch again',async()=>{
  for(const delay of [100,1200])for(const lost of [true,false]){
    const f=fixture({delay,lost,work:5000}),id=randomUUID(),response=await f.call('exec_command',id);
    assert.equal(response.status,lost?502:200);
    assert.deepEqual(f.receipts,[lost?'uncertain':'completed']);
    assert.equal(f.starts.length,1);
    assert.equal(f.count.check,delay===100?0:1);
    assert.equal((await f.call('exec_command',id)).status,409);
    assert.equal(f.down.filter(x=>x.type==='tpn-call').length,1);
    assert.equal(f.starts.length,1);
  }
});
