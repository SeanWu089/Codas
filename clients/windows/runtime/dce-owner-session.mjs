import {createPublicKey,verify} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

// Session consent is separate from a workspace grant. Only a fresh detached
// DCE host can supply its in-memory challenge. No ticket or clock is saved.
const fail=()=>{throw Error('DCE_LOCAL_CONSENT_REQUIRED');};
const digest=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const keys=['challenge','networkId','ownerId','nodeId','issuer','platform','label','profile','roots','sequence','grantDigest','signedAt','notAfter'];
export function ownerSessionBytes(request) {
  if(!request||Object.keys(request).length!==keys.length||!keys.every(k=>Object.hasOwn(request,k)))fail();
  return Buffer.from(JSON.stringify(['codas-windows-owner-session-v1',...keys.map(k=>request[k])]));
}

// A separate signed intent permits login recovery. The activation deadline
// only bounds first delivery to a fresh host. A one-shot ticket cannot opt in.
export function ownerLoginBytes(request) {
  const fields=[...keys,'account','intent'];
  if(!request||Object.keys(request).length!==fields.length||!fields.every(k=>Object.hasOwn(request,k))||
     !digest(request.account)||request.intent!=='login-until-disabled-v1')fail();
  return Buffer.from(JSON.stringify(['codas-windows-owner-login-v1',...fields.map(k=>request[k])]));
}
export const verifyWindowsOwnerSession=options=>verifyConsent(options,false,false);
export const verifyLoginActivation=options=>verifyConsent(options,true,false);
export const verifySavedLogin=options=>verifyConsent(options,true,true);
async function verifyConsent({proof,challenge,selected,roots,label,adapter,clock,account},login,saved) {
  const {pin,profile}=selected;
  const r=proof?.request;
  if(!digest(r?.challenge)||(!saved&&r.challenge!==challenge)||
     (login&&(account!==r.account||roots?.length!==1))||
     profile.workspaceAuthorizationMode!=='owner-v2'||profile.transport!=='shared-wss-v1'||
     r.networkId!==pin.networkId||r.ownerId!==pin.ownerId||r.nodeId!==pin.nodeId||
     r.issuer!==pin.endpoint||r.platform!=='win32'||r.label!==label||
     r.profile!=='workspace-lite-v1'||!Array.isArray(roots)||!roots.length||
     !isDeepStrictEqual(roots,profile.executionRoots)||!isDeepStrictEqual(r.roots,roots)||
     !Number.isSafeInteger(r.sequence)||r.sequence<1||!digest(r.grantDigest)||
     !Number.isSafeInteger(r.signedAt)||!Number.isSafeInteger(r.notAfter)||
     r.notAfter-r.signedAt!==90000||typeof proof.signature!=='string'||
     !/^[A-Za-z0-9_-]{86}$/.test(proof.signature)||Object.keys(proof).length!==2)fail();
  const key=createPublicKey({key:Buffer.from(profile.ownerPublicKey,'base64url'),format:'der',type:'spki'});
  if(key.asymmetricKeyType!=='ed25519'||!verify(null,login?ownerLoginBytes(r):ownerSessionBytes(r),key,Buffer.from(proof.signature,'base64url')))fail();
  const live=()=>{const time=clock.now();return clock.ready()&&Number.isSafeInteger(time)&&r.signedAt<=time&&(saved||time<r.notAfter);};
  if(!live())fail();
  const {currentOwnerAuthorization,OWNER_GRANT_UNTIL_REVOKED}=await import('./network-router/src/dce-owner-authorization.js');
  const grant=await currentOwnerAuthorization({identity:pin,issuer:pin.endpoint,platform:'win32',ownerPublicKey:profile.ownerPublicKey,
    localRoots:roots,store:adapter.store,latestDigest:adapter.latestDigest,clock:clock.now});
  if(grant?.sequence!==r.sequence||grant.digest!==r.grantDigest||
     grant.expiresAt!==OWNER_GRANT_UNTIL_REVOKED||!isDeepStrictEqual(grant.roots,roots)||!live())fail();
  return true;
}
