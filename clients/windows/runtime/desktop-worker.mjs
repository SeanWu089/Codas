import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, realpath, stat, rename, lstat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {runtimeLayout} from './runtime-session.mjs';
import { startManagedBackend, BACKEND_URL as LEGACY_URL } from './managed-backend.mjs';
import { AgentConfigStore } from './core/src/agent-config.js';
import { enrollAgent, runAgent } from './core/src/agent.js';
import { validateOrigin, pinnedConfigStore, probeCoordinator, classifyJob, canApprove, authorizeSessionTool, validateWindowsRootScope, parseWorkspaceRoots, desktopCandidateMode, isDceLocalMetadata } from './desktop-policy.mjs';

const send = (value) => { if (!process.stdout.destroyed) process.stdout.write(JSON.stringify(value)+'\n'); };
const {manifest,dce:dceOnly,port:backendPort,stateFolder}=await runtimeLayout();
const localBase=process.env.LOCALAPPDATA || os.homedir();
const stateDir=path.join(localBase,stateFolder,'state-v3');
const backendUrl='http://127.0.0.1:'+backendPort;
let store = null, sessionOrigin = null;
const profilePath = path.join(stateDir, 'profile.json');
let active = false, stopping = false, connected = false, pending = null, backend = null;
let coreCandidate=null, corePoll=null, viewPoll=null;
let publicProbe = null, lastProbeAt = 0, publicEpoch = 0;
const equalPath = (a,b) => a.toLowerCase() === b.toLowerCase();
const fail = (code) => { throw Error(code); };
const diagnostic = (layer,value) => send({type:'diagnostic',layer,value});
async function probePublic(force=false) {
  if(!sessionOrigin || stopping || connected || coreCandidate || publicProbe || (!force && Date.now()-lastProbeAt<15000)) return;
  const epoch=++publicEpoch;
  lastProbeAt=Date.now();diagnostic('public','checking');
  publicProbe=probeCoordinator(sessionOrigin);
  try { const result=await publicProbe;
    if(!stopping && !connected && epoch===publicEpoch) diagnostic('public',result);
  } finally {publicProbe=null;}
}
const state = (value, coreDevice = null) => {
  const wasConnected=connected;
  connected = value === 'connected';
  if (!connected) settle(false);
  if(connected) {++publicEpoch;diagnostic('public','reachable');}
  else if(value==='reconnecting') void probePublic(wasConnected);
  send({type:'state',value,coreDevice:value==='connected'&&!stopping?coreDevice:null});
};
function settle(approved) {
  if (!pending) return;
  const p = pending;
  pending = null;
  clearTimeout(p.timer);
  p.resolve(approved === true);
  send({type:'confirmationClosed',id:p.id});
}
async function stop() {
  if (stopping) return;
  stopping = true;
  connected = false;
  settle(false);
  send({type:'state',value:'stopped'});
  clearInterval(corePoll);
  clearInterval(viewPoll);
  try { await coreCandidate?.stop(); } catch { send({type:'error',code:'DCE_STOP_UNVERIFIED'}); }
  // Close only the foreground worker's own backend; IPC also closes it if the worker dies.
  await backend?.close();
  process.stdout.write('',()=>process.exit(0));
  setTimeout(()=>process.exit(0),250).unref();
}
async function validateWorkspace(value) {
  const home=await realpath(os.homedir());
  const roots=[];
  for(const selected of parseWorkspaceRoots(value)) {
    const {root,drive}=validateWindowsRootScope(selected,home,process.env.SystemRoot||'C:\\Windows');
    const canonical=await realpath(root).catch(()=>fail('WORKSPACE_REQUIRED'));
    if(!equalPath(path.resolve(canonical),path.resolve(root))||!(await stat(canonical)).isDirectory())fail('WORKSPACE_SCOPE_REQUIRED');
    // Fixed local disks only; do not accept mapped network or removable drives.
    const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const {stdout}=await promisify(execFile)(ps,['-NoProfile','-NonInteractive','-Command',`[int]([System.IO.DriveInfo]::new('${drive}').DriveType)`],{windowsHide:true,timeout:8000});
    if(stdout.trim()!=='3')fail('WORKSPACE_SCOPE_REQUIRED');
    if(!roots.some(x=>equalPath(x,canonical)))roots.push(canonical);
  }
  return roots;
}
async function checkApprovedBackend(root) {
  if (!backend) fail('BUNDLED_BACKEND_UNAVAILABLE');
  await backend.check();
}
async function verifyApprovedBackend(root) {
  diagnostic('backend','checking');
  try { await checkApprovedBackend(root);diagnostic('backend','reachable'); }
  catch(e) {
    diagnostic('backend',e?.message==='BACKEND_SCOPE_MISMATCH'?'scope_mismatch':e?.message==='APPROVED_BACKEND_CONFIG_REQUIRED'?'config_required':'unavailable');
    throw e;
  }
}
async function readPaired() {
  try { return await store.load(); }
  catch(e) { if(e?.code==='ENOENT') return null; throw e; }
}
async function writeProfile(config) {
  await mkdir(stateDir,{recursive:true});
  const temp=profilePath+'.tmp';
  await writeFile(temp,JSON.stringify({endpoint:config.routerUrl,workspace:config.device.roots[0],workspaces:config.device.roots,paired:true},null,2),'utf8');
  await rename(temp,profilePath);
}
async function requestApproval(job, root, mode) {
  if (!canApprove({enabled:!stopping,connected,expiresAt:job.expiresAt})) return false;
  const kind=classifyJob(job);
  if (kind.type==='deny') return false;
  if (kind.type==='protocol') return true;
  if (mode==='session-v1') return authorizeSessionTool({mode,kind,job,
    getState:()=>({enabled:active&&!stopping,connected}),
    verifyBackend:()=>verifyApprovedBackend(root)});
  if (pending) return false;
  const remaining=Number.isSafeInteger(job.expiresAt)? job.expiresAt-Date.now():20000;
  if (remaining <= 0) return false;
  const id=randomUUID();
  const allowed=await new Promise(resolve=>{
    pending={id,resolve,timer:setTimeout(()=>settle(false),Math.min(20000,remaining))};
    send({type:'confirmation',id,name:kind.name,description:kind.description,timeoutSeconds:Math.ceil(Math.min(20000,remaining)/1000)});
  });
  if (!allowed || !canApprove({enabled:!stopping,connected,expiresAt:job.expiresAt})) return false;
  try { await verifyApprovedBackend(root); }
  catch { return false; }
  return canApprove({enabled:!stopping,connected,expiresAt:job.expiresAt});
}
const loginDir=path.join(localBase,'CodasWindowsDceRuntime','network-v2');
const loginFile=path.join(loginDir,'owner-login.json');
async function accountDigest(){
  const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const {stdout}=await promisify(execFile)(ps,['-NoProfile','-NonInteractive','-Command',
    '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],{windowsHide:true,timeout:8000});
  if(!/^S-1-\d+(-\d+)+$/.test(stdout.trim()))fail('DCE_LOCAL_CONSENT_REQUIRED');
  return (await import('node:crypto')).createHash('sha256').update(stdout.trim()).digest('hex');
}
async function savedLogin(){
  const {createWindowsPrivateDirectoryAdapter}=await import('./network-state-acl.mjs');
  await createWindowsPrivateDirectoryAdapter({appFolder:'CodasWindowsDceRuntime',batchRead:true})(loginDir,{create:false});
  const info=await lstat(loginFile);
  if(!info.isFile()||info.nlink!==1||info.size>16384)fail('DCE_LOCAL_CONSENT_REQUIRED');
  return JSON.parse(await readFile(loginFile,'utf8'));
}
let saving;
async function explicitStop(){
  if(dceOnly){
    stopping=true;active=false;
    try{
      await saving?.catch(()=>{});
      const {unlink}=await import('node:fs/promises');
      await unlink(loginFile).catch(e=>{if(e.code!=='ENOENT')throw e;});
    }catch{send({type:'error',code:'DCE_STOP_UNVERIFIED'});}
    stopping=false;
  }
  await stop();
}
async function start(message) {
  if(active || stopping) return;
  active=true;
  state('connecting');
  let stage='preflight';
  try {
    if(process.platform!=='win32') fail('WINDOWS_REQUIRED');
    const ownerStart=message.type==='owner-start';
    const resume=message.type==='login-resume';
    let saved;
    if(resume){
      if(!dceOnly||!manifest.workspaceToolsSupported||message.localConsent!==undefined||
         message.authorizationMode!=='session-v1')fail('DCE_LOCAL_CONSENT_REQUIRED');
      saved=await savedLogin();
      message.endpoint=saved.request.issuer;
      message.workspace=saved.request.roots[0];
    }else if(ownerStart){
      if(!dceOnly||message.localConsent!==undefined||!message.hostChallenge||
          !message.ownerSession||message.authorizationMode!=='session-v1'||
          manifest.workspaceToolsSupported!==true)fail('DCE_LOCAL_CONSENT_REQUIRED');
    }else if(message.localConsent!==true) fail('LOCAL_CONSENT_REQUIRED');
    // A local start and a signed one-time Owner start are distinct consent paths.
    const authorizationMode=message.authorizationMode==='session-v1'?'session-v1':'per-task';
    if((message.dceStandalone===true)!==dceOnly || (dceOnly && manifest.workspaceToolsSupported===true && message.workspaceToolProfile!=='workspace-lite-v1'))fail('DCE_PROFILE_UNVERIFIED');
    const workspaceToolProfile=dceOnly&&manifest.workspaceToolsSupported===true&&message.workspaceToolProfile==='workspace-lite-v1'&&authorizationMode==='session-v1'?'workspace-lite-v1':undefined;
    const origin=validateOrigin(message.endpoint);
    sessionOrigin=origin;
    // Existing enrollment is a read-only input. No DCE backend credentials,
    // worktrees or session generations are stored under the old agent.
    const localStore=new AgentConfigStore(path.join(localBase,'CodasWindowsAgent','state-v3','agent.json'));
    store=dceOnly?localStore:pinnedConfigStore(localStore,origin);
    const roots=await validateWorkspace(message.workspace);
    const root=roots[0];
    let config=dceOnly&&workspaceToolProfile?null:await readPaired();
    if(config) {
      if((!dceOnly&&config.routerUrl!==origin) || config.devspace?.baseUrl!==LEGACY_URL ||
          config.device?.platform!=='win32' || !Array.isArray(config.device.roots) || !config.device.roots.length ||
          config.device.roots.some(r=>typeof r!=='string')) fail('PAIRING_PROFILE_MISMATCH');
    }
    // Materialize an explicitly owner-provisioned production profile before
    // starting the managed backend. Missing or invalid DCE provisioning
    // fails closed; it is not permission to switch back to legacy SSE.
    let ownerAuthorization,gatewayClock;
    const clockReady=()=>!gatewayClock||gatewayClock.ready();
    let candidateDir=path.join(process.env.LOCALAPPDATA,'CodasWindowsNetworkPreview','network-v2');
    const {createWindowsPrivateDirectoryAdapter}=await import('./network-state-acl.mjs');
    let verify=createWindowsPrivateDirectoryAdapter({appFolder:'CodasWindowsNetworkPreview',batchRead:true});
    if(dceOnly){
      if((!config&&!workspaceToolProfile)||authorizationMode!=='session-v1')fail('DCE_LOCAL_CONSENT_REQUIRED');
      const {existingDceSelection}=await import('./network-router/src/dce-existing-state.js');
      const selected=await existingDceSelection({localAppData:process.env.LOCALAPPDATA,
        verifyPrivateDirectory:appFolder=>createWindowsPrivateDirectoryAdapter({appFolder,isolatedBeta:true,batchRead:true,sessionReader:true})});
      candidateDir=selected.directory;verify=selected.verify;
      if(selected.pin.endpoint!==origin)fail('DCE_PROFILE_UNVERIFIED');
      // Refuse an incomplete capability upgrade before starting DevSpace.
      if(workspaceToolProfile){
        const {prepareWindowsWorkspace}=await import('./dce-workspace-access.mjs');
        if(selected.profile.workspaceAuthorizationMode==='owner-v2'){
          const {syncWindowsGatewayClock}=await import('./dce-gateway-clock.mjs');
          gatewayClock=await syncWindowsGatewayClock({selected});
          if(stopping)return;
        }
        try{ownerAuthorization=await prepareWindowsWorkspace({selected,roots,clock:gatewayClock?.now});}
        catch{fail('DCE_WORKSPACE_GRANT_REQUIRED');}
      }
      if(ownerStart){
        if(!ownerAuthorization||!gatewayClock)fail('DCE_LOCAL_CONSENT_REQUIRED');
        const {verifyWindowsOwnerSession}=await import('./dce-owner-session.mjs');
        await verifyWindowsOwnerSession({proof:message.ownerSession,challenge:message.hostChallenge,
          selected,roots,label:os.hostname().toLowerCase(),adapter:ownerAuthorization,clock:gatewayClock});
        if(stopping)return;
      }
      if(resume||(ownerStart&&message.loginApproval)){
        if(!ownerAuthorization||!gatewayClock||roots.length!==1||
           !equalPath(roots[0],path.join(os.homedir(),'Desktop')))fail('DCE_LOCAL_CONSENT_REQUIRED');
        const {verifyLoginActivation,verifySavedLogin}=await import('./dce-owner-session.mjs');
        const options={selected,roots,label:os.hostname().toLowerCase(),adapter:ownerAuthorization,
          account:await accountDigest(),clock:gatewayClock,challenge:message.hostChallenge};
        if(resume)await verifySavedLogin({...options,proof:saved});
        else await verifyLoginActivation({...options,proof:message.loginApproval});
        if(stopping)return;
      }
      // Fail before starting the backend if the previous member still owns
      // its port. The operator coordinates an exclusive, reversible handoff.
      const {createServer}=await import('node:net');
      const probe=createServer();
      await new Promise((resolve,reject)=>{probe.once('error',()=>reject(Error('DCE_MEMBER_ALREADY_RUNNING')));probe.listen(selected.profile.port,'127.0.0.1',()=>probe.close(resolve));});
    }else{
      const {prepareProductionDceProfile}=await import('./network-router/src/dce-production-profile.js');
      await prepareProductionDceProfile({directory:candidateDir,verifyPrivateDirectory:verify,
        legacyDevice:config?.device,approvedRoots:roots,localConsent:authorizationMode==='session-v1'});
    }
    diagnostic('backend','checking');
    backend=await startManagedBackend({stateDir,port:backendPort,root:roots,previousRoots:config?.device.roots,isStopping:()=>stopping,onExit:()=>{if(!stopping){send({type:'error',code:'BUNDLED_BACKEND_UNAVAILABLE'});void stop();}}});
    process.env.CODAS_DEVSPACE_AUTH_FILE=backend.authFile;
    await verifyApprovedBackend(root);
    if(stopping) return;
    // Explicit production-candidate mode is hosted by the same worker that
    // owns the verified local backend and access grant. Never run legacy SSE
    // concurrently with this candidate. Missing profile leaves RC9 unchanged.
    const candidateFile=path.join(candidateDir,'dce-client.private.json');
    let candidateMode=false, candidatePresent=false;
    try {
      const s=await lstat(candidateFile);
      candidatePresent=true;
      if(!s.isFile()||s.isSymbolicLink())fail('DCE_PROFILE_UNVERIFIED');
      await verify(candidateDir,{create:false});
      const candidateProfile=JSON.parse(await readFile(candidateFile,'utf8'));
      candidateMode=desktopCandidateMode(candidateProfile)==='local-router';
      if(candidateMode){
        if((!config&&!(dceOnly&&workspaceToolProfile))||authorizationMode!=='session-v1')fail('DCE_LOCAL_CONSENT_REQUIRED');
        if(stopping)return;
        const {startDceDesktopCandidate}=await import('./network-router/src/dce-desktop-candidate.js');
        const {DevSpaceLocalOAuth}=await import('./network-router/src/devspace-local-auth.js');
        const localOAuth=new DevSpaceLocalOAuth({baseUrl:backendUrl,ownerTokenPath:backend.authFile});
        let tokenRequest=null;
        const accessToken=()=>tokenRequest??(tokenRequest=localOAuth.accessToken().finally(()=>{tokenRequest=null;}));
        const authorizePayload=async payload=>{
          if(!active||stopping||!clockReady())return false;
          if(isDceLocalMetadata(payload))return true;
          const job={expiresAt:Date.now()+15000,payload:{type:'devspace-http',request:{method:'POST',path:'/mcp',bodyBase64:Buffer.from(JSON.stringify(payload)).toString('base64')}}};
          const kind=classifyJob(job);
          if(kind.type==='protocol')return true;
          return authorizeSessionTool({mode:authorizationMode,kind,job,getState:()=>({enabled:active&&!stopping,connected:active&&!stopping}),verifyBackend:()=>verifyApprovedBackend(root)});
        };
        coreCandidate=await startDceDesktopCandidate({directory:candidateDir,verifyPrivateDirectory:verify,clock:gatewayClock?.now,localRouter:{label:os.hostname(),roots,workspaceToolProfile,ownerAuthorization,remoteTaskMode:workspaceToolProfile?'remote-workspace-v1':undefined,backendPort,hasConsent:()=>active&&!stopping,checkBackend:async()=>{await backend.check();return !stopping&&clockReady();},accessToken,authorizePayload,proxy:process.env.HTTPS_PROXY||process.env.https_proxy||process.env.HTTP_PROXY||process.env.http_proxy||undefined}});
        if(!coreCandidate)fail('DCE_PROFILE_UNVERIFIED');
        if(stopping){await coreCandidate.stop();return;}
        // Publish status independently of the renderer. Match the Mac DCE
        // signed-ledger display rather than the old SSE coordinator view.
        if(ownerStart&&message.loginApproval){
          saving=writeFile(loginFile,JSON.stringify(message.loginApproval),{flag:'wx',mode:0o600,flush:true});
          await saving;
          if(stopping)return;
          send({type:'loginEnabled'});
        }
        state('reconnecting');
        const publish=()=>send({type:'coreCandidate',value:coreCandidate.status()});
        let viewBusy=false;
        const publishView=async()=>{
          if(stopping||viewBusy)return;viewBusy=true;
          void gatewayClock?.refresh();
          try{const value=await coreCandidate.readDisplayView();if(!stopping)send({type:'networkView',source:'dce',value});}
          finally{viewBusy=false;}
        };
        publish();corePoll=setInterval(publish,1000);
        void publishView();viewPoll=setInterval(()=>{void publishView();},3000);
        // Remain alive and keep the already authorized backend owned by this
        // worker even while the original coordinator is offline.
        await new Promise(resolve=>{const timer=setInterval(()=>{if(stopping){clearInterval(timer);resolve();}},250);});
        return;
      }
    } catch(e){if(e.code!=='ENOENT'||candidatePresent)throw e;}
    if(dceOnly)fail('DCE_PROVISIONING_REQUIRED');
    // The legacy origin is irrelevant to a provisioned local DCE contender.
    void probePublic(true);
    if(!config) {
      const code=typeof message.pairing==='string'?message.pairing.trim():'';
      if(code.length<16) fail('PAIRING_REQUIRED');
      stage='pairing';
      config=await enrollAgent({
        routerUrl:origin,pairingToken:code,deviceId:'windows-'+randomUUID(),
        label:os.hostname(),roots,devspaceBaseUrl:backendUrl,configStore:store
      });
    }
    else if(JSON.stringify(config.device.roots)!==JSON.stringify(roots)) {
      // Only an explicit local reconnect can update advertised scope; keep
      // the pinned origin, device ID, agent token and backend owner token.
      config=await store.save({...config,device:{...config.device,roots}});
    }
    // Never print the token or copy another installation's credentials.
    if(stopping) return;
    await writeProfile(config);
    send({type:'paired',endpoint:origin,workspace:root,workspaces:roots});
    stage='sse';
    await runAgent({configStore:store,transport:'sse',stopSignal:()=>stopping,
      onSessionState:state,authorizeJob:job=>requestApproval(job,root,authorizationMode)});
    if(!stopping) state('stopped');
  } catch(e) {
    if(!stopping) {
      const known=['WINDOWS_REQUIRED','LOCAL_CONSENT_REQUIRED','HTTPS_ORIGIN_REQUIRED','LEGACY_INGRESS_RETIRED','WORKSPACE_REQUIRED','WORKSPACE_SCOPE_REQUIRED','APPROVED_BACKEND_CONFIG_REQUIRED','BACKEND_SCOPE_MISMATCH','APPROVED_BACKEND_UNAVAILABLE','BUNDLED_BACKEND_MISSING','BUNDLED_BACKEND_UNAVAILABLE','PAIRING_PROFILE_MISMATCH','PAIRING_REQUIRED','DCE_PROFILE_UNVERIFIED','DCE_LOCAL_CONSENT_REQUIRED','DCE_PROVISIONING_REQUIRED','DCE_MEMBER_ALREADY_RUNNING','DCE_WORKSPACE_GRANT_REQUIRED'];
      const code=known.includes(e?.message)?e.message:
        stage==='sse'&&e?.code==='SSE_UNAVAILABLE'?'SSE_UNAVAILABLE':
        stage==='sse'&&[401,403].includes(e?.status)?'SSE_AUTH_REJECTED':
        stage==='sse'&&e?.status===409?'SSE_LEASE_CONFLICT':
        stage==='pairing'&&[401,403].includes(e?.status)?'PAIRING_REJECTED':
        stage==='pairing'?'PAIRING_FAILED':'CONNECTION_OR_PAIRING_FAILED';
      send({type:'error',code});
    }
  } finally {
    active=false;
    stop();
  }
}
process.stdout.on('error',()=>process.exit(0));
const input=createInterface({input:process.stdin,terminal:false});
input.on('line',line=>{
  if(line.length>65536 || stopping) return;
  let msg;try{msg=JSON.parse(line);}catch{return;}
  if(msg?.type==='start'||msg?.type==='owner-start'||msg?.type==='login-resume') void start(msg);
  else if(msg?.type==='stop') void (msg.explicit===true?explicitStop():stop());
  else if(msg?.type==='approve' && pending && msg.id===pending.id) settle(msg.allow===true);
});
input.on('close',stop);
process.stdin.on('error',stop);
process.on('SIGINT',stop);
process.on('SIGTERM',stop);
