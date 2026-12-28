import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {mkdtemp,rm,mkdir,realpath,copyFile,cp,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import os from 'node:os';
import path from 'node:path';
import {newNetworkIdentity,newNodeId} from '../../../../src/network-identity.js';
import {createOwnerRequest,issueOwnerDecision,ownerDecisionDigest,OWNER_GRANT_UNTIL_REVOKED,currentOwnerAuthorization} from '../../../../src/dce-owner-authorization.js';
import {signWorkspaceGrant} from '../../../../src/dce-workspace-grant.js';
import {createWindowsPrivateDirectoryAdapter} from '../network-state-acl.mjs';

test('Windows standalone workspace authorization with protected storage', {timeout:120000},async t=>{
  const tmp=await realpath(await mkdtemp(path.join(os.tmpdir(),'codas-owner-')));
  t.after(()=>rm(tmp,{force:true,recursive:true}));
  // Load the packaged import layout without relying on a repository node_modules.
  await cp(new URL('../../../../src/',import.meta.url),path.join(tmp,'network-router','src'),{recursive:true});
  await writeFile(path.join(tmp,'network-router','package.json'),'{"type":"module"}');
  const entry=path.join(tmp,'dce-workspace-access.mjs');
  await copyFile(new URL('../dce-workspace-access.mjs',import.meta.url),entry);
  const {prepareWindowsWorkspace}=await import(pathToFileURL(entry));
  const win=process.platform==='win32',folder='CodasDceBeta20260101';
  const directory=path.join(tmp,folder,'network-v2');
  const verify=win?createWindowsPrivateDirectoryAdapter({appFolder:folder,environment:{...process.env,LOCALAPPDATA:tmp},isolatedBeta:true,batchRead:true,sessionReader:true}):undefined;
  if(win)await verify(directory,{create:true});
  else await mkdir(directory,{recursive:true,mode:0o700});
  const net=newNetworkIdentity(),identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:net.coreNodeId};
  const keys=generateKeyPairSync('ed25519'),ownerPublicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64url');
  const issuer='https://example.test',roots=win?[tmp]:['C:\\Users\\Fixture\\Desktop'],platform='win32';
  const signer={publicKey:async()=>ownerPublicKey,sign:async bytes=>sign(null,bytes,keys.privateKey).toString('base64url')};
  const scope={identity,issuer,platform,ownerPublicKey};
  const enrollmentFile='device.private.json',secret=randomBytes(32).toString('hex');
  const profile={...identity,endpoint:issuer,publicIssuer:issuer,ownerPublicKey,executionRoots:roots,enrollmentFile,transport:'shared-wss-v1',workspaceAuthorizationMode:'owner-v2'};
  const selected={directory,profile,verify,pin:{...identity,endpoint:issuer}};
  const write=(name,v)=>writeFile(path.join(directory,name),JSON.stringify(v),{mode:0o600});
  await write(enrollmentFile,{nodeId:identity.nodeId,authToken:secret});
  const now=Date.now(),clock=()=>now;
  const issue=(extra={})=>issueOwnerDecision({ownerPublicKey,signer,clock,operation:'approve',request:createOwnerRequest({...scope,roots,clock}),roots,
    expiresAt:OWNER_GRANT_UNTIL_REVOKED,confirm:async()=>true,authorizeRequest:async()=>true,authorizeTarget:async()=>true,...extra});
  const grant=await issue(),digest=ownerDecisionDigest(grant,ownerPublicKey);
  let history=[grant],latest=digest,calls=0;
  const fetchFn=async(url,init)=>{
    calls++;
    assert.equal(init.headers.authorization,'Bearer '+secret);
    assert.equal(init.headers['x-codassol-installation-id'],identity.nodeId);
    assert.ok([issuer+'/v2/owner-current',issuer+'/v2/owner-history'].includes(url));
    const result=url.endsWith('/owner-current')?{digest:latest}:history.slice(JSON.parse(init.body).payload.after);
    return Response.json({result});
  };
  const run=(extra={})=>prepareWindowsWorkspace({selected,roots,clock,fetchFn,...extra});
  await t.test('refuse expanded roots, identity mismatch or unknown mode before network',async()=>{
    await assert.rejects(run({roots:[...roots,'C:\\Other']}));
    for(const change of [{nodeId:newNodeId()},{workspaceAuthorizationMode:'unknown'},{enrollmentFile:'../other'}])
      await assert.rejects(run({selected:{...selected,profile:{...profile,...change}}}));
    assert.equal(calls,0);
  });
  await t.test('V1 remains explicit, separate and cannot rescue V2',async()=>{
    const payload={version:1,profile:'workspace-lite-v1',...identity,issuer,roots:[tmp],expiresAt:now+60000};
    const old=signWorkspaceGrant(payload,keys.privateKey.export({type:'pkcs8',format:'der'}).toString('base64url'));
    await write('dce-workspace-grant.json',old);
    assert.equal(await run({roots:[tmp],selected:{...selected,profile:{...profile,workspaceAuthorizationMode:undefined}}}),undefined);
    history=[{...grant,signature:'invalid'}];
    await assert.rejects(run());
    history=[];
    await assert.rejects(run());
    history=[grant];
  });
  let adapter;
  await t.test('synchronize signed decision, reopen and recheck online',async()=>{
    adapter=await run();
    assert.equal(adapter.submit,undefined);
    assert.deepEqual(await adapter.store.load(),grant);
    assert.equal(await (await run()).latestDigest(),digest);
    assert.equal((await currentOwnerAuthorization({...scope,...adapter,localRoots:roots,clock})).expiresAt,OWNER_GRANT_UNTIL_REVOKED);
  });
  await t.test('deny stale, unavailable and revoked authority despite cached grant',async()=>{
    latest='0'.repeat(64);
    await assert.rejects(run());
    assert.equal(await currentOwnerAuthorization({...scope,...adapter,localRoots:roots,clock}),null);
    await assert.rejects(run({fetchFn:async()=>Response.json({},{status:403})}));
    const revoke=await issue({operation:'revoke',previous:grant});
    history.push(revoke);latest=ownerDecisionDigest(revoke,ownerPublicKey);
    await assert.rejects(run(),/DCE_WORKSPACE_GRANT_REQUIRED/);
    assert.deepEqual(await adapter.store.load(),revoke);
    history=[grant];latest=digest;
    await assert.rejects(run());
  });
});
