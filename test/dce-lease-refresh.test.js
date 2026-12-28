import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {startDceWssMember} from '../src/dce-wss-member.js';
import {refreshDceLease} from '../deploy/cloudflare-dce/lease-refresh.js';
import {createHash,randomBytes} from 'node:crypto';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {createDceElectionState,applyDceElectionAction} from '../src/dce-election.js';
import {dceLedgerManifest} from '../src/dce-membership-ledger.js';
import {createDceNodeSupervisor} from '../src/dce-node-supervisor.js';

function scenario({negotiated=true,within=20500}={}){
  const {networkId,ownerId,coreNodeId:nodeId}=newNetworkIdentity(),identity={networkId,ownerId,nodeId};
  const ledger={version:2,networkId,ownerId,revision:1,nodes:[nodeId,newNodeId()].map(n=>({
    nodeId:n,label:'Test desktop',platform:'darwin',credentialHash:randomBytes(32).toString('base64url'),coreAllowed:true,revoked:false}))};
  let state=createDceElectionState({ledger,domain:'https://fixture.example.test'}),now=100000,local=true,observed;
  const calls=[],cost={};
  const hash=s=>createHash('sha256').update(s).digest('hex');
  function invoke(action,payload={}){
    const token=randomBytes(32).toString('hex');
    const r=applyDceElectionAction({state,action,actor:nodeId,payload,now,newToken:token,
      newTokenHash:hash(token),presentedTokenHash:payload.claim?hash(payload.claim.fencingToken):undefined});
    state=r.state;
    return r.result;
  }
  let beforeSend,afterSend,floorFail=false,badLedger=false;
  const delay=k=>{now+=cost[k]??0;};
  const client={nodeId,async request(action,payload){
    calls.push(action);delay(action);return invoke(action,payload);
  },get refreshLease(){
    if(!negotiated)return undefined;
    return async payload=>{
      calls.push('refresh');delay('refresh');
      if(beforeSend)beforeSend(payload);
      if(payload.claim.expiresAt!==state.authority.lease?.expiresAt||!invoke('verify-state',payload))return null;
      const updated=invoke('renew',{claim:payload.claim});
      if(afterSend)return afterSend(updated);
      return updated;
    };
  }};
  const floor={async observe(s){delay('floor');observed={...identity,epoch:s.epoch,...s.latest};},
    async load(){delay('floor');if(floorFail)throw Error('unreadable');return observed;}};
  const replica={async load(){delay('replica');return badLedger?{...ledger,revision:2}:ledger;},async accept(){throw Error('unexpected');}};
  const node=createDceNodeSupervisor({identity,client,clock:()=>now,localConsent:()=>local,
    runtimeReady:()=>true,renewWithinMs:within,replica,floor});
  return {node,calls,cost,advance(n){now+=n;},left:()=>state.authority.lease.expiresAt-now,
    before(f){beforeSend=f;},after(f){afterSend=f;},disable(){local=false;},badFloor(){floorFail=true;},
    changedReplica(){badLedger=true;},otherEpoch(){observed.epoch++;},
    barrier(){state={...state,pending:{manifest:dceLedgerManifest({...ledger,revision:2}),acknowledged:[]}};}};
}

async function serving(options){
  const f=scenario(options);
  assert.equal((await f.node.step()).mayServe,true);
  f.advance(10000);f.calls.length=0;
  return f;
}

test('a slow but live connection refreshes once without a second proof or cold HTTP',async()=>{
  for(const negotiated of [false,true]){
    const f=await serving({negotiated});
    Object.assign(f.cost,{status:3900,floor:350,replica:350,'verify-state':3900,renew:11750,refresh:3900});
    assert.equal((await f.node.step()).mayServe,negotiated);
    assert.deepEqual(f.calls,negotiated?['refresh']:['status','verify-state','renew']);
    assert.equal(f.left(),negotiated?30000:-250);
  }
});

test('older servers keep their single HTTP renewal and fresh admission proof',async()=>{
  const f=await serving({negotiated:false});
  assert.equal((await f.node.step()).mayServe,true);
  assert.deepEqual(f.calls,['status','verify-state','renew']);
  f.calls.length=0;
  assert.equal(await f.node.authorizeRequest(),true);
  assert.deepEqual(f.calls,['verify-state']);
});

test('a missing, advanced or different local floor and a changed replica cannot refresh',async()=>{
  for(const kind of ['badFloor','otherEpoch','changedReplica']){
    const f=await serving();f[kind]();
    assert.equal((await f.node.step()).mayServe,false);
    assert.equal(f.node.canAdmit(),false);
    assert.deepEqual(f.calls,[]);
  }
});

test('expiry, membership changes, loss of consent and shutdown invalidate delayed renewals',async()=>{
  for(const kind of ['barrier','expired','consent','shutdown','token','epoch','duration','stale']){
    const f=await serving();
    if(kind==='barrier')f.before(()=>f.barrier());
    if(kind==='expired')f.cost.refresh=20500;
    f.after(v=>{
      if(kind==='consent')f.disable();
      if(kind==='shutdown')f.node.stop();
      if(kind==='token')return {...v,fencingToken:'f'.repeat(64)};
      if(kind==='epoch')return {...v,epoch:v.epoch+1};
      if(kind==='duration')return {...v,expiresAt:v.expiresAt+6000};
      if(kind==='stale')return {...v,expiresAt:v.expiresAt-10000};
      return v;
    });
    assert.equal((await f.node.step()).mayServe,false,kind);
    assert.equal(f.node.canAdmit(),false,kind);
    assert.deepEqual(f.calls,['refresh'],kind);
  }
});

test('uncertain refresh fences first and reconciles a committed write via status and proof',async()=>{
  const f=await serving();
  f.after(()=>{throw Error('reply lost');});
  assert.equal((await f.node.step()).mayServe,false);
  assert.equal(f.node.canAdmit(),false);
  assert.deepEqual(f.calls,['refresh']);
  f.advance(500);
  assert.equal((await f.node.step()).mayServe,true);
  assert.deepEqual(f.calls,['refresh','status','verify-state']);
  assert.equal(await f.node.authorizeRequest(),true);
});

test('a failed concurrent request proof cannot be undone by a late renewal',async()=>{
  const f=await serving();
  f.after(async v=>{
    f.badFloor();
    assert.equal(await f.node.authorizeRequest(),false);
    return v;
  });
  assert.equal((await f.node.step()).mayServe,false);
  assert.equal(f.node.canAdmit(),false);
});

test('journal uses exact version, live claim, epoch and previous expiry as a single condition',()=>{
  const net=newNetworkIdentity(),actor=net.coreNodeId;
  const ledger={version:2,networkId:net.networkId,ownerId:net.ownerId,revision:1,nodes:[
    {nodeId:actor,platform:'darwin',coreAllowed:true,label:'Test',credentialHash:randomBytes(32).toString('base64url'),revoked:false}]};
  const config={ownerPublicKey:'test',networkId:net.networkId,ownerId:net.ownerId,domain:'https://fixture.example.test'};
  let election=createDceElectionState({ledger,domain:config.domain});
  const digest=dceLedgerManifest(ledger).digest;
  const coords={networkId:net.networkId,ownerId:net.ownerId,revision:1,digest};
  election=applyDceElectionAction({state:election,actor,now:1000,action:'ack',payload:{...coords,durable:true}}).state;
  const key='e'.repeat(64);
  const first=applyDceElectionAction({state:election,actor,action:'acquire',now:1000,
    payload:{...coords,observedEpoch:0},newToken:'a'.repeat(64),newTokenHash:key});
  const state={election:{...first.state,durability:'journal'},ownerPublicKey:config.ownerPublicKey};
  const payload={...coords,observedEpoch:1,claim:first.result};
  const input={state,config,actor,payload,now:11000,presentedTokenHash:key};
  const next=refreshDceLease(input);
  assert.equal(next.remaining,20000);
  assert.deepEqual(next.lease,{ownerId:actor,epoch:1,expiresAt:41000});
  assert.equal(state.election.authority.lease.expiresAt,31000);
  for(const change of [{state:next.state},{now:31000},{actor:newNodeId()},{presentedTokenHash:'f'.repeat(64)},
    {payload:{...payload,revision:2}},{payload:{...payload,observedEpoch:2}},
    {state:{...state,election:{...state.election,acknowledged:[]}}},
    {state:{...state,election:{...state.election,pending:{manifest:state.election.manifest,acknowledged:[]}}}}])
    assert.equal(refreshDceLease({...input,...change}),null);
});

function connected(t,negotiated){
  t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:100000});
  const ws=new EventEmitter(),sent=[];
  const emit=value=>ws.emit('message',JSON.stringify(value),false);
  ws.readyState=1;ws.bufferedAmount=0;
  ws.send=value=>{if(value!=='ping')sent.push(JSON.parse(value));};
  ws.terminate=()=>{if(ws.readyState===1){ws.readyState=3;ws.emit('close');}};
  const member=startDceWssMember({issuer:'https://fixture.invalid',nodeId:newNodeId(),secret:'a'.repeat(64),
    service:{origin:'http://127.0.0.1:23456'},active:()=>true,openSocket:()=>ws});
  t.after(()=>member.stop());
  emit({type:'ready',version:1,controlReads:1,...(negotiated?{leaseRefresh:1}:{})});
  const payload={claim:{epoch:1,expiresAt:120000,fencingToken:'local'}};
  return {ws,sent,emit,member,payload};
}

test('old ready messages never opt in to a socket mutation',async t=>{
  const {member,sent}=connected(t,false);
  assert.equal(member.refreshLease,undefined);
  assert.deepEqual(sent,[]);
});

test('socket replies cannot cross read and renewal IDs and only one renewal may run',async t=>{
  const {member,emit,sent,payload}=connected(t,true);
  const first=member.refreshLease(payload);
  await assert.rejects(member.refreshLease(payload));
  const proof=member.controlRead('status');
  assert.deepEqual(sent.map(m=>m.type),['lease-refresh','control-read']);
  emit({type:'control-result',id:sent[0].id,ok:true,result:true});
  emit({type:'lease-result',id:sent[1].id,ok:true,epoch:1,expiresAt:125000});
  emit({type:'lease-result',id:sent[0].id,ok:true,epoch:1,expiresAt:130000});
  emit({type:'control-result',id:sent[1].id,ok:true,result:'verified'});
  assert.deepEqual(await first,{...payload.claim,expiresAt:130000});
  assert.equal(await proof,'verified');
});

test('lost lease replies expire once without replay or dropping the execution socket',async t=>{
  const {member,emit,sent,ws,payload}=connected(t,true);
  const expired=assert.rejects(member.refreshLease(payload));
  t.mock.timers.tick(6000);await expired;
  emit({type:'lease-result',id:sent[0].id,ok:true,epoch:1,expiresAt:130000});
  assert.equal(sent.length,1);assert.equal(ws.readyState,1);
  const send=member.refreshLease;
  const pending=assert.rejects(send(payload));
  ws.terminate();await pending;
  await assert.rejects(send(payload));
  assert.equal(member.refreshLease,undefined);
});
