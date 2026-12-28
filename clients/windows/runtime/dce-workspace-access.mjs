import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {isDeepStrictEqual as same} from 'node:util';
import {createDcePrivateStorage} from './network-router/src/dce-private-storage.js';
import {verifyWorkspaceGrant} from './network-router/src/dce-workspace-grant.js';
import {createOwnerGateway} from './network-router/src/dce-owner-gateway.js';
import {createOwnerAuthorizationStore} from './network-router/src/dce-owner-authorization-store.js';
import {currentOwnerAuthorization} from './network-router/src/dce-owner-authorization.js';

// Called after the native session gate, fixed-drive validation and live
// selection verification. Only the enrolled profile selects the authority.
// A failed Owner sync must never consult the legacy signed file.
export async function prepareWindowsWorkspace({selected,roots,fetchFn,clock=Date.now}) {
  const {directory,verify:verifyPrivateDirectory,profile,pin}=selected;
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory});
  async function read(name,max) {
    const file=path.join(directory,name);
    await storage.checkFile(file,max);
    return JSON.parse(await readFile(file,'utf8'));
  }
  const scope={identity:pin,issuer:pin.endpoint,ownerPublicKey:profile.ownerPublicKey};
  if(profile.workspaceAuthorizationMode===undefined) {
    const grant=await read('dce-workspace-grant.json',32768);
    await verifyWorkspaceGrant({...scope,grant,localRoots:roots,clock});
    return undefined;
  }
  if(profile.workspaceAuthorizationMode!=='owner-v2'||profile.transport!=='shared-wss-v1'||
     profile.endpoint!==pin.endpoint||profile.publicIssuer!==pin.endpoint||
     !['device.private.json','production-enrollment.private.json'].includes(profile.enrollmentFile)||
     !Array.isArray(roots)||!roots.length||!same(roots,profile.executionRoots)||
     !['networkId','ownerId','nodeId'].every(k=>profile[k]===pin[k])) {
    throw Error('DCE_PROFILE_UNVERIFIED');
  }
  const enrollment=await read(profile.enrollmentFile,4096);
  if(enrollment.nodeId!==pin.nodeId)throw Error('DCE_PROFILE_UNVERIFIED');
  const owner={...scope,platform:'win32'};
  const store=createOwnerAuthorizationStore({...owner,directory,verifyPrivateDirectory});
  const gateway=createOwnerGateway({...owner,store,secret:enrollment.authToken,fetchFn,clock});
  await gateway.sync(roots);
  const current=await currentOwnerAuthorization({...owner,store,localRoots:roots,latestDigest:gateway.latestDigest,clock});
  if(!current||!same(current.roots,roots))throw Error('DCE_WORKSPACE_GRANT_REQUIRED');
  // Limit the running candidate to checking the effective authority.
  return Object.freeze({store,latestDigest:gateway.latestDigest});
}
