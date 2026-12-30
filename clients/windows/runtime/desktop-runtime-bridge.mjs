// Shared Standard/Debug runtime entrypoint. Detached host owns one worker;
// renderer attach/detach never changes node consent or election state.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {randomBytes} from 'node:crypto';
import {lstat,readFile,writeFile,unlink} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {createWindowsPrivateDirectoryAdapter} from './network-state-acl.mjs';
import {hostRuntime,attachRuntime,runtimeLayout} from './runtime-session.mjs';

const {folder,dce}=await runtimeLayout();
if((process.argv[3]==='dce')!==dce)throw Error('RUNTIME_LAYOUT_MISMATCH');
const dir=path.join(process.env.LOCALAPPDATA||'',folder,'network-v2');
const record=path.join(dir,'session.json');
const consent=path.join(dir,'owner-login.json');
async function disableLogin(){
  if(!dce||!(await exists(dir)))return;
  await verify(dir,{create:false});
  await unlink(consent).catch(e=>{if(e.code!=='ENOENT')throw e;});
}
// A hard shutdown may leave an otherwise valid private session record.
// Require a missing PID and exclusive cleanup. Never signal a live process.
async function retireExitedHost(){
  const lock=path.join(dir,'retire.lock');
  await writeFile(lock,'',{flag:'wx',mode:0o600});
  try{
    if(!(await exists(record)))return;
    const raw=await readFile(record,'utf8'),p=JSON.parse(raw);
    if(p.version!==1||!Number.isSafeInteger(p.pid)||p.pid<=0||p.pid>2147483647||
       !Number.isInteger(p.port)||p.port<1||p.port>65535||!/^[a-f0-9]{64}$/.test(p.secret))return;
    try{process.kill(p.pid,0);return;}catch(e){if(e.code!=='ESRCH')return;}
    if(await readFile(record,'utf8')===raw)await unlink(record);
  }finally{await unlink(lock);}
}
const here=path.dirname(fileURLToPath(import.meta.url));
const verify=createWindowsPrivateDirectoryAdapter({appFolder:folder,batchRead:true});
const exists=async file=>{try{await lstat(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}};
const emit=value=>{if(!process.stdout.destroyed)process.stdout.write(JSON.stringify(value)+'\n');};
async function host(ownerStart=false){
  // The explicit start client already created and protected this directory.
  // Recheck the complete existing ACL in one batch before publishing.
  await verify(dir,{create:false});
  if(await exists(record))return;
  const child=spawn(process.execPath,['--use-env-proxy',path.join(here,'desktop-worker.mjs')],{cwd:here,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const output=createInterface({input:child.stdout});const secret=randomBytes(32).toString('hex');let published=false,initialTimer,exitHandled=false,session;
  child.stdin.on('error',()=>{});
  const worker={pid:child.pid,onMessage:fn=>output.on('line',line=>{try{fn(JSON.parse(line));}catch{}}),onExit:fn=>{const once=code=>{if(!exitHandled){exitHandled=true;fn(code);}};child.once('exit',once);child.once('error',()=>once(null));},send:value=>{if(value.type==='start'||value.type==='owner-start'||value.type==='login-resume')clearTimeout(initialTimer);child.stdin.write(JSON.stringify(value)+'\n');}};
  try{
    session=await hostRuntime({worker,secret,ownerStart,onExit:verified=>{clearTimeout(initialTimer);if(published&&verified)void unlink(record).catch(()=>{});}});
    // Exclusive publication fences concurrent host launches. Do not overwrite a
    // stale or foreign record or kill an unknown process to recover it.
    await writeFile(record,JSON.stringify({version:1,pid:process.pid,port:session.port,secret}),{flag:'wx',mode:0o600});published=true;
    initialTimer=setTimeout(()=>session.stop(),ownerStart?420000:60000);initialTimer.unref();
  }catch(error){session?.close();if(!session)child.kill();throw error;}
  process.on('SIGTERM',()=>session.stop());process.on('SIGINT',()=>session.stop());
}
async function client(mode){
  const ownerStart=dce&&mode==='owner-start';
  if(mode==='stop')await disableLogin();
  if(!(await exists(dir))){if(mode!=='start'&&!ownerStart)return;await verify(dir,{create:true});}
  else await verify(dir,{create:false});
  if(dce&&(mode==='start'||ownerStart)&&await exists(record))await retireExitedHost();
  if(ownerStart&&await exists(record))throw Error('DCE_MEMBER_ALREADY_RUNNING');
  if(!(await exists(record))){
    if(mode!=='start'&&!ownerStart)return;
    const daemon=spawn(process.execPath,['--use-env-proxy',fileURLToPath(import.meta.url),ownerStart?'owner-host':'host',dce?'dce':'agent'],{cwd:here,detached:true,windowsHide:true,stdio:'ignore'});
    daemon.on('error',()=>{});daemon.unref();
    // Cold native ACL verification can be slow on busy Windows hosts.
    for(let i=0;i<450&&!(await exists(record));i++)await sleep(100);
  }
  if(!(await exists(record)))throw Error('RUNTIME_HOST_UNAVAILABLE');
  await verify(dir,{create:false});
  const profile=JSON.parse(await readFile(record,'utf8'));
  if(profile.version!==1||!Number.isSafeInteger(profile.pid)||profile.pid<=0)throw Error('RUNTIME_HOST_UNAVAILABLE');
  let stopped=false,detaching=false,input;
  const attachment=await attachRuntime({port:profile.port,secret:profile.secret,onEvent:value=>{if(value.type==='runtimeHostExited'&&value.verified===true)stopped=true;emit(value);},onClose:()=>{if(!detaching&&!stopped){emit({type:'error',code:'RUNTIME_HOST_CHANNEL_LOST'});process.exitCode=2;}input?.close();process.stdin.pause();}});
  if(ownerStart&&(!attachment.challenge||attachment.started||attachment.stopping)){
    attachment.detach();throw Error('DCE_MEMBER_ALREADY_RUNNING');
  }
  emit({type:'runtimeAttached',started:attachment.started,stopping:attachment.stopping,...(ownerStart?{challenge:attachment.challenge}:{})});
  if(mode==='stop'){attachment.send({type:'stop'});return;}
  input=createInterface({input:process.stdin,terminal:false});
  input.on('line',line=>{if(line.length>65536)return;try{const msg=JSON.parse(line);if((ownerStart?['owner-start','stop']:['start','stop','approve',...(dce&&mode==='start'?['login-resume']:[])]).includes(msg?.type))attachment.send(msg);}catch{}});
  const detach=()=>{detaching=true;attachment.detach();process.stdin.pause();};
  input.on('close',detach);process.stdin.on('error',detach);process.stdout.on('error',detach);
}
try{
  if(process.platform!=='win32'||!process.env.LOCALAPPDATA)throw Error('WINDOWS_REQUIRED');
  const mode=process.argv[2];
  if(dce&&mode==='disable-login')await disableLogin();else if(mode==='host'||(dce&&mode==='owner-host'))await host(mode==='owner-host');else if(['start','attach','stop'].includes(mode)||(dce&&mode==='owner-start'))await client(mode);else throw Error('RUNTIME_HOST_UNAVAILABLE');
}catch{if(process.argv[2]!=='host')emit({type:'error',code:'RUNTIME_HOST_UNAVAILABLE'});process.exitCode=2;}
