import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {dceLedgerManifest} from '../src/dce-membership-ledger.js';
import {createDceNodeSupervisor} from '../src/dce-node-supervisor.js';
import {createDceHttpClient} from '../src/dce-http-client.js';

function fixture({follower=false,fail=false}={}){
  const {networkId,ownerId,coreNodeId:nodeId}=newNetworkIdentity();
  const identity={networkId,ownerId,nodeId};
  const ledger={version:2,networkId,ownerId,revision:1,nodes:[nodeId,newNodeId()].map((nodeId,i)=>({
    nodeId,label:'Peer '+i,credentialHash:randomBytes(32).toString('base64url'),
    platform:i?'win32':'darwin',coreAllowed:true,revoked:false}))};
  let now=100000;
  const claim={ownerId:nodeId,epoch:1,expiresAt:now+30000,fencingToken:randomBytes(32).toString('hex')};
  const status={protocol:2,networkId,ownerId,latest:dceLedgerManifest(ledger),pending:null,
    acknowledged:[nodeId],epoch:follower?1:0,leaderNodeId:follower?ledger.nodes[1].nodeId:null,leaseExpiresAt:follower?claim.expiresAt:null};
  const releases=[];
  const client={nodeId,async request(action,p){
    if(action==='status')return {...status};
    if(action==='acquire'){
      Object.assign(status,{epoch:1,leaderNodeId:nodeId,leaseExpiresAt:claim.expiresAt});
      return claim;
    }
    if(action==='verify-state')return p.claim===claim;
    if(action==='release'){
      releases.push(p.claim);
      if(fail)throw Error('lost acknowledgement');
      return p.claim===claim;
    }
    throw Error('unexpected operation');
  }};
  const supervisor=createDceNodeSupervisor({identity,client,clock:()=>now,
    replica:{load:async()=>ledger,async accept(){}},floor:{async observe(){}},
    runtimeReady:()=>true,localConsent:()=>true});
  return {supervisor,claim,releases,expire:()=>{now=claim.expiresAt;}};
}

test('stop fences immediately, then permits one voluntary release with the original claim',async()=>{
  const {supervisor,claim,releases}=fixture();
  assert.equal((await supervisor.step()).mayServe,true);
  const retire=supervisor.stop();
  assert.equal(supervisor.canAdmit(),false);
  assert.equal(await supervisor.authorizeRequest(),false);
  assert.equal(supervisor.stop(),undefined);
  assert.deepEqual(releases,[]);
  assert.deepEqual(await Promise.all([retire(),retire()]),[true,false]);
  assert.deepEqual(releases,[claim]);
  assert.equal((await supervisor.step()).mayServe,false);
});

test('candidate, expired lease and discarded shutdown action leave election untouched',async()=>{
  const other=fixture({follower:true});
  assert.equal((await other.supervisor.step()).role,'candidate');
  assert.equal(other.supervisor.stop(),undefined);
  assert.deepEqual(other.releases,[]);
  for(const expired of [false,true]){
    const f=fixture();
    assert.equal((await f.supervisor.step()).mayServe,true);
    const retire=f.supervisor.stop();
    if(expired){f.expire();assert.equal(await retire(),false);}
    assert.deepEqual(f.releases,[]);
  }
});

test('an ambiguous release cannot be replayed or restore service',async()=>{
  const {supervisor,releases}=fixture({fail:true});
  await supervisor.step();
  const retire=supervisor.stop();
  assert.equal(await retire(),false);
  assert.equal(await retire(),false);
  assert.equal(releases.length,1);
  assert.equal(supervisor.canAdmit(),false);
});

test('voluntary release uses a bounded single HTTP attempt even on a transient failure',async()=>{
  let attempts=0,signal;
  const client=createDceHttpClient({nodeId:newNodeId(),endpoint:'https://fixture.invalid',
    secret:randomBytes(32).toString('hex'),readAttempts:3,fetchFn:async(url,options)=>{
      assert.equal(new URL(url).pathname,'/v2/release');
      attempts++;signal=options.signal;
      return Response.json({},{status:503});
    }});
  await assert.rejects(client.request('release',{}),/unavailable/);
  assert.equal(attempts,1);
  assert.equal(signal.aborted,false);
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('release exceeded shutdown budget')),2800);
    signal.addEventListener('abort',()=>{clearTimeout(timer);resolve();},{once:true});
  });
});
