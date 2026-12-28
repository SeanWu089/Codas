import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {newNodeId} from '../src/network-identity.js';
import {parseWorkspaceLiteCall} from '../src/dce-workspace-tools.js';
import {createHandoffGate,dispatchCoreRead,handoffHint,handoffFailure,handoffToolError} from '../deploy/cloudflare-dce/handoff.js';

const id=newNodeId(),rpc=(name,args={})=>({jsonrpc:'2.0',method:'tools/call',id:0,params:{name,arguments:args}});
test('only exact public reads and explicit checkout can wait before dispatch',()=>{
  const hint=r=>handoffHint(r,parseWorkspaceLiteCall(r));
  assert.equal(hint(rpc('codas_list_devices')),'core');
  assert.equal(hint(rpc('codas_dce_status')),'core');
  const open={path:'/fixture',mode:'checkout',device_id:id};
  assert.equal(hint(rpc('open_workspace',open)),id);
  for(const r of [rpc('open_workspace',{...open,mode:'worktree'}),rpc('open_workspace',{...open,base_ref:'HEAD'}),
    rpc('open_workspace',{path:'/fixture'}),rpc('open_workspace',{...open,device_id:'core'}),
    rpc('exec_command',{workspace_id:'a',cmd:'echo once'}),rpc('apply_patch',{workspace_id:'a',patch:'text'}),
    rpc('write_stdin',{workspace_id:'a',session_id:1,chars:''}),rpc('read',{workspace_id:'a',path:'a'}),
    rpc('codas_dce_status',{extra:true}),rpc('codas_list_devices',[]),rpc('codas_list_devices',null),
    {...rpc('codas_dce_status'),id:null}])assert.equal(hint(r),null);
});

function setup(t){
  t.mock.timers.enable({apis:['setTimeout','Date'],now:100});
  const state={},gate=createHandoffGate({snapshot:()=>state,limit:1,timeoutMs:100,settleMs:10});
  const controller=new AbortController();
  return {state,gate,controller,signal:controller.signal,tick:n=>t.mock.timers.tick(n)};
}
test('a new Core must verify the current epoch before a waiting read resumes',async t=>{
  const {gate,state,signal,tick}=setup(t);
  const waiting=gate.wait('core',signal);
  tick(10);state.route={epoch:3};state.socket={};gate.acquired(3);
  gate.verified(2);tick(20);
  assert.equal(gate.wait('core',signal).reason,'busy');
  gate.verified(3);tick(10);
  assert.deepEqual(await waiting,{reason:null,waitMs:40});
  assert.equal(gate.wait('core',signal),null);
});

test('a connected socket alone cannot open a workspace and repeated events cannot extend the budget',async t=>{
  const {gate,state,signal,tick}=setup(t);
  const a={desktop:true};
  state.route={epoch:5};state.socket={deserializeAttachment:()=>a};
  const waiting=gate.wait(id,signal);
  for(let i=0;i<10;i++){tick(10);gate.changed();}
  assert.deepEqual(await waiting,{reason:'target',waitMs:100});
  a.tpnSession=randomUUID();gate.changed();
  assert.equal(gate.wait(id,signal),null);
});

test('abort, capacity, blocked membership, failed observations and core timeout leave no waiters',async t=>{
  const {gate,state,controller,signal,tick}=setup(t);
  const first=gate.wait(id,signal);
  assert.equal(gate.wait('core',signal).reason,'busy');
  controller.abort();
  assert.equal((await first).reason,'cancelled');
  const fresh=new AbortController().signal;
  const second=gate.wait(id,fresh);
  state.blocked=true;gate.changed();
  assert.equal((await second).reason,'blocked');
  state.blocked=false;
  const third=gate.wait(id,fresh);
  state.route={epoch:2};state.socket={deserializeAttachment(){throw Error('lost peer');}};gate.changed();
  await assert.rejects(third,/lost peer/);
  delete state.route;
  const last=gate.wait('core',fresh);
  tick(100);
  assert.deepEqual(await last,{reason:'core',waitMs:100});
});

test('only known internal pre-dispatch failures may claim that nothing was sent',async()=>{
  const q=rpc('codas_dce_status');
  for(const [reason,expected] of [['core','DCE_CORE_SWITCHING'],['target','DCE_TARGET_UNAVAILABLE'],
    ['busy','DCE_HANDOFF_BUSY'],['cancelled','DCE_HANDOFF_CANCELLED'],['blocked','DCE_ROUTE_UNAVAILABLE']]){
    const result=handoffToolError(q,handoffFailure(reason));
    assert.equal(result.status,200);
    const data=await result.json();
    assert.equal(data.id,q.id);assert.equal(data.result.isError,true);
    assert.deepEqual(data.result.structuredContent,{error_code:expected,dce_reason:expected,dispatched:false});
  }
  for(const status of [401,403,502,503])assert.equal(handoffToolError(q,new Response(null,{status})),null);
  assert.equal(handoffToolError(q,handoffFailure('unknown')),null);
});

function readRequest(payload=rpc('codas_dce_status'),headers={},signal){
  return new Request('https://dce.internal/wss-dispatch',{method:'POST',headers,body:JSON.stringify(payload),signal});
}

test('a replacement for the same node needs the old claim or a later epoch, even after hibernation',async t=>{
  const {state,gate,signal,tick}=setup(t);
  const saved={awaitingEpoch:6};
  state.route={epoch:6};state.socket={deserializeAttachment:()=>saved};
  const read=gate.wait('core',signal);
  tick(5);gate.verified(5);
  assert.equal(gate.wait('core',signal).reason,'busy');
  tick(10);delete saved.awaitingEpoch;gate.verified(6);
  assert.deepEqual(await read,{reason:null,waitMs:15});
  saved.awaitingEpoch=6;state.route={epoch:7};
  assert.equal(gate.wait('core',signal),null);
});

test('a forged hint, a mutation, a workspace open, and a desktop operation can never enter the read retry loop',async()=>{
  const fail=()=>assert.fail('must not dispatch');
  const header={'x-dce-handoff':'core'};
  const samples=[rpc('open_workspace',{device_id:id,path:'/test',mode:'checkout'}),rpc('exec_command',{cmd:'echo once',workspace_id:'a'}),
    rpc('apply_patch'),rpc('write_stdin'),rpc('read'),rpc('codas_dce_status',{extra:'x'})];
  const requests=[...samples.map(q=>readRequest(q,header)),readRequest(rpc('codas_list_devices'),{...header,'x-codas-operation':'operation'})];
  for(const req of requests)assert.equal((await dispatchCoreRead(req,{admit:fail,dispatch:fail})).status,400);
});

test('only exact read refusals may retry, with a shared deadline and no false not-sent claim',async()=>{
  for(const [code,reason] of [['core_authority_unavailable','DCE_CORE_SWITCHING'],['local_busy','DCE_HANDOFF_BUSY']]){
    const times=[],attempts=[];let now=500;
    const res=await dispatchCoreRead(readRequest(),{clock:()=>now,
      admit:async({notBefore,deadline})=>{times.push([notBefore,deadline]);now=notBefore;},
      dispatch:async req=>{attempts.push(await req.json());return Response.json({error:code},{status:503});}});
    assert.deepEqual(times,[[500,10500],[1000,10500],[2500,10500]]);
    assert.deepEqual(attempts,Array(3).fill(rpc('codas_dce_status')));
    const output=await handoffToolError(rpc('codas_dce_status'),res).json();
    assert.equal(output.result.structuredContent.dce_reason,reason);
    assert.equal(Object.hasOwn(output.result.structuredContent,'dispatched'),false);
    assert.doesNotMatch(output.result.content[0].text,/not sent/i);
  }
});

test('no retry for ambiguous, busy-looking, oversized, unknown, access or malformed replies',async()=>{
  for(const [status,body] of [[502,{error:'upstream_outcome_unknown'}],[401,{}],[403,{}],
    [503,{error:'local_busy',result:1}],[503,{error:'authorization_state_unavailable'}],
    [503,{error:'x'.repeat(1025)}],[503,{error:'unexpected'}],[503,null]]){
    let count=0;
    const result=await dispatchCoreRead(readRequest(),{admit:async()=>null,
      dispatch:async()=>{count++;return body?Response.json(body,{status}):new Response('bad',{status});}});
    assert.equal(count,1);assert.equal(result.status,status);
    if(status!==503)assert.equal(handoffToolError(rpc('codas_dce_status'),result),null);
  }
});

test('expiry, abort and grant revocation between refusals stop the read without another frame',async()=>{
  for(const end of ['expired','cancelled','revoked','busy']){
    let count=0,now=10;
    const ctrl=new AbortController();
    const response=await dispatchCoreRead(readRequest(undefined,{},ctrl.signal),{
      clock:()=>now,
      admit:async()=>{
        if(count===0)return null;
        if(end==='expired')now=10010;
        if(end==='cancelled')ctrl.abort();
        if(end==='revoked')return Response.json({error:'invalid_token'},{status:401});
        if(end==='busy')return handoffFailure('busy');
      },
      dispatch:async()=>{count++;return Response.json({error:'local_busy'},{status:503});}
    });
    assert.equal(count,1);
    assert.equal(response.status,end==='revoked'?401:503);
    assert.equal(response.headers.has('x-dce-not-sent'),false);
  }
});
