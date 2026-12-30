import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {copyFile,cp,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {newNetworkIdentity,newNodeId} from '../../../../src/network-identity.js';
import {createOwnerRequest,issueOwnerDecision,ownerDecisionDigest,OWNER_GRANT_UNTIL_REVOKED} from '../../../../src/dce-owner-authorization.js';
import {attachRuntime,hostRuntime} from '../runtime-session.mjs';

const nonce=()=>randomBytes(32).toString('hex');
test('One-time Windows Owner consent is bound to an online until-revoked decision',async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'dce-session-'));
  t.after(()=>rm(tmp,{force:true,recursive:true}));
  await cp(new URL('../../../../src/',import.meta.url),join(tmp,'network-router','src'),{recursive:true});
  await writeFile(join(tmp,'network-router','package.json'),'{"type":"module"}');
  const entry=join(tmp,'dce-owner-session.mjs');
  await copyFile(new URL('../dce-owner-session.mjs',import.meta.url),entry);
  const {ownerSessionBytes,verifyWindowsOwnerSession,ownerLoginBytes,verifyLoginActivation,verifySavedLogin}=await import(pathToFileURL(entry));
  const keys=generateKeyPairSync('ed25519'),ownerPublicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64url');
  const signBytes=(bytes,key=keys.privateKey)=>sign(null,bytes,key).toString('base64url');
  const net=newNetworkIdentity(),identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:net.coreNodeId};
  const roots=['C:\\Users\\Fixture\\Desktop'],label='testmachine',issuer='https://example.test',platform='win32';
  const challenge=nonce(),signedAt=Date.now();let time=signedAt+250,online=true;
  const clock={now:()=>time,ready:()=>online};
  const pin={...identity,endpoint:issuer};
  const profile={...pin,publicIssuer:issuer,ownerPublicKey,executionRoots:roots,transport:'shared-wss-v1',workspaceAuthorizationMode:'owner-v2'};
  const selected={pin,profile};
  const issue=(extra={})=>issueOwnerDecision({ownerPublicKey,signer:{publicKey:async()=>ownerPublicKey,sign:async b=>signBytes(b)},
    request:createOwnerRequest({identity,issuer,platform,ownerPublicKey,roots,clock:()=>signedAt-2000}),
    operation:'approve',roots,expiresAt:OWNER_GRANT_UNTIL_REVOKED,clock:()=>signedAt-1000,confirm:async()=>true,
    authorizeTarget:async()=>true,authorizeRequest:async()=>true,...extra});
  const grant=await issue(),digest=ownerDecisionDigest(grant,ownerPublicKey);
  const adapter={store:{load:async()=>grant},latestDigest:async()=>digest};
  const packet=(extra={},key)=>{
    const request={...identity,challenge,issuer,platform,label,roots,sequence:1,grantDigest:digest,
      profile:'workspace-lite-v1',signedAt,notAfter:signedAt+90000,...extra};
    return {request,signature:signBytes(ownerSessionBytes(request),key)};
  };
  const proof=packet(),run=(extra={})=>verifyWindowsOwnerSession({proof,challenge,selected,roots,label,adapter,clock,...extra});
  const deny=extra=>assert.rejects(run(extra),/DCE_LOCAL_CONSENT_REQUIRED/);
  await t.test('exact identity, label, workspace, challenge and Owner signature',async()=>{
    assert.equal(await run(),true);
    for(const change of [{challenge:nonce()},{sequence:2},{grantDigest:nonce()},{nodeId:newNodeId()},{label:'other'},
      {issuer:'https://other.example.test'},{roots:[...roots,'C:\\Other']},{platform:'darwin'},{profile:'other'}])
      await deny({proof:packet(change)});
    await deny({proof:packet({},generateKeyPairSync('ed25519').privateKey)});
    await deny({proof:{...proof,request:{...proof.request,signedAt:signedAt+1,notAfter:signedAt+90001}}});
    await deny({proof:{...proof,request:{...proof.request,other:true}}});
    await deny({proof:{...proof,extra:true}});
    await deny({roots:['C:\\Other']});
    await deny({selected:{pin,profile:{...profile,workspaceAuthorizationMode:undefined}}});
  });
  await t.test('login is a distinct decision, pinned to the account, grant and device',async()=>{
    const account=nonce(),request={...proof.request,account,intent:'login-until-disabled-v1'};
    const ticket={request,signature:signBytes(ownerLoginBytes(request))};
    const args={proof:ticket,challenge,selected,roots,label,adapter,clock,account};
    assert.ok(await verifyLoginActivation(args));
    await assert.rejects(verifyLoginActivation({...args,challenge:nonce()}));
    await assert.rejects(verifySavedLogin({...args,proof}));
    await deny({proof:ticket});
    time=signedAt+86400000;
    await assert.rejects(verifyLoginActivation(args));
    assert.ok(await verifySavedLogin({...args,challenge:undefined}));
    for(const patch of [{account:nonce()},{label:'other'},{roots:['other']},
      {adapter:{...adapter,latestDigest:async()=>nonce()}},
      {proof:{...ticket,request:{...request,intent:'other'}}},
      {proof:{...ticket,signature:proof.signature}}]){
      await assert.rejects(verifySavedLogin({...args,...patch}));
    }
    online=false;await assert.rejects(verifySavedLogin(args));online=true;time=signedAt+10;
  });
  await t.test('only a fresh 90 s delivery window, including after a slow authority check',async()=>{
    await deny({proof:packet({notAfter:signedAt+90001})});
    time=signedAt-1;await deny();
    time=signedAt+90000;await deny();
    time=signedAt+89999;assert.ok(await run());
    await deny({adapter:{...adapter,latestDigest:async()=>{time++;return digest;}}});
    time=signedAt+10;online=false;await deny();online=true;
  });
  await t.test('denies stale, unavailable, revoked and time-limited grants',async()=>{
    await deny({adapter:{...adapter,latestDigest:async()=>nonce()}});
    await deny({adapter:{...adapter,latestDigest:async()=>{throw Error('offline');}}});
    for(const other of [await issue({operation:'revoke',previous:grant,clock:()=>signedAt}),await issue({expiresAt:signedAt+300000})]){
      const d=ownerDecisionDigest(other,ownerPublicKey);
      await deny({adapter:{store:{load:async()=>other},latestDigest:async()=>d},proof:packet({grantDigest:d,sequence:other.decision?.sequence??1})});
    }
  });
});

test('Owner session host consumes a single authenticated challenge and never restores it',async t=>{
  async function start(ownerStart) {
    const secret=nonce(),sent=[];
    const host=await hostRuntime({secret,ownerStart,worker:{pid:101,onExit:()=>{},onMessage:()=>{},send:v=>sent.push(v)}});
    t.after(()=>host.close());
    const connect=()=>attachRuntime({port:host.port,secret});
    return {sent,connect,client:await connect()};
  }
  const normal=await start(false);
  assert.equal(normal.client.challenge,undefined);
  const {sent,connect,client}=await start(true);
  assert.match(client.challenge,/^[a-f0-9]{64}$/);
  const value={type:'owner-start',dceStandalone:true,authorizationMode:'session-v1',workspaceToolProfile:'workspace-lite-v1',
    ownerSession:{request:{challenge:client.challenge}}};
  normal.client.send(value);
  client.send({...value,localConsent:true});
  client.send({type:'start',authorizationMode:'session-v1',localConsent:true});
  client.send({...value,ownerSession:{request:{challenge:nonce()}}});
  client.send({...value,dceStandalone:false});
  client.send({...value,hostChallenge:'untrusted'});
  client.send(value);
  for(let i=0;i<100&&!sent.length;i++)await sleep(20);
  assert.deepEqual(sent,[{...value,hostChallenge:client.challenge}]);
  client.detach();
  const second=await connect();
  assert.equal(second.started,true);assert.equal(second.challenge,undefined);
  second.send(value);second.send({type:'stop'});
  for(let i=0;i<100&&sent.length<2;i++)await sleep(20);
  assert.deepEqual(sent.map(m=>m.type),['owner-start','stop']);
  const other=await start(true);
  assert.notEqual(other.client.challenge,client.challenge);
  other.client.send(value);other.client.send({type:'stop'});
  for(let i=0;i<100&&!other.sent.length;i++)await sleep(20);
  assert.deepEqual(other.sent,[{type:'stop',explicit:true}]);assert.deepEqual(normal.sent,[]);
});
