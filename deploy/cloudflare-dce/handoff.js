import {isNodeId} from '../../src/network-identity.js';
import {validMessageId} from '../../src/dce-wss-protocol.js';

// Internal routing hint. The ingress removes any caller-supplied copy.
// No commands, existing handles, implicit destinations or worktree creation.
export function handoffHint(rpc,call){
  if(rpc?.jsonrpc!=='2.0'||rpc.method!=='tools/call'||
      !(typeof rpc.id==='string'||Number.isSafeInteger(rpc.id)))return null;
  if(call?.name==='open_workspace'){
    const {device_id,mode,base_ref}=call.args;
    return isNodeId(device_id)&&mode==='checkout'&&base_ref===undefined?device_id:null;
  }
  const params=rpc.params,args=params?.arguments??{};
  if(['codas_dce_status','codas_list_devices'].includes(params?.name)&&
      Object.keys(params).every(k=>k==='name'||k==='arguments')&&
      params.arguments!==null&&typeof args==='object'&&!Array.isArray(args)&&!Object.keys(args).length)return 'core';
  return null;
}

// These are wake-up hints only. Neither a socket nor a successful prior
// verify-state replaces live admission, grant, fence or reservation checks.
export function createHandoffGate({snapshot,clock=Date.now,limit=8,timeoutMs=10000,settleMs=400}){
  const waiting=new Set();
  let acquiring;
  function changed(){for(const check of [...waiting])check();}
  function acquired(epoch){
    acquiring={epoch,until:clock()+timeoutMs};
    changed();
  }
  function verified(epoch){
    if(acquiring?.epoch!==epoch){changed();return;}
    // Acquisition also invalidates the candidate's existing lifecycle tick.
    // Let the proof reply reach it before the first status frame. A second
    // successful proof means the follow-up tick has already started.
    if(acquiring.readyAt!==undefined)acquiring=undefined;
    else acquiring.readyAt=clock()+settleMs;
    changed();
  }
  function missing(target,now){
    const {route,socket,blocked}=snapshot(target);
    if(blocked)return 'blocked';
    if(!route)return 'core';
    if(target==='core'){
      if(!socket||socket.deserializeAttachment?.()?.awaitingEpoch===route.epoch)return 'core';
      if(acquiring?.epoch===route.epoch&&now<acquiring.until){
        if(acquiring.readyAt===undefined)return 'core';
        if(now<acquiring.readyAt)return 'settling';
      }
    }else{
      const a=socket?.deserializeAttachment();
      if(!a?.desktop||!validMessageId(a.tpnSession))return 'target';
    }
    return null;
  }
  // One absolute budget spans every event. No stored requests or background
  // polling. An event can only wake an original request that is still live.
  function wait(target,signal,{deadline=Infinity,notBefore=0}={}){
    const start=clock(),end=Math.min(start+timeoutMs,deadline);
    if(signal.aborted)return {reason:'cancelled'};
    if(start>=end||notBefore>=end)return {reason:'core'};
    const first=missing(target,start);
    if(!first&&start>=notBefore)return null;
    if(first==='blocked'||waiting.size>=limit)return {reason:first==='blocked'?'blocked':'busy'};
    return new Promise((resolve,reject)=>{
      let timer;
      function finish(reason,error){
        if(!waiting.delete(check))return;
        clearTimeout(timer);
        signal.removeEventListener('abort',cancel);
        if(error)return reject(error);
        resolve({reason,waitMs:Math.max(0,clock()-start)});
      }
      function cancel(){finish('cancelled');}
      function check(){
        try{
          clearTimeout(timer);
          const now=clock(),why=missing(target,now);
          if(signal.aborted)return cancel();
          if(now>=end||now<start)return finish(why==='target'?'target':'core');
          if((!why&&now>=notBefore)||why==='blocked')return finish(why);
          const next=!why?notBefore:why==='settling'?Math.min(acquiring.readyAt,end):end;
          timer=setTimeout(check,next-now);
        }catch(error){finish(null,error);}
      }
      waiting.add(check);
      signal.addEventListener('abort',cancel,{once:true});
      check();
    });
  }
  return {wait,acquired,verified,changed};
}

const failures={
  target_busy:['DCE_TARGET_BUSY','The selected device is still handling earlier requests. Wait for them to finish.'],
  core:['DCE_CORE_SWITCHING','DCE is waiting for a verified Core. Try again shortly.'],
  target:['DCE_TARGET_UNAVAILABLE','The selected device has not joined its execution channel. Check its access and connection.'],
  busy:['DCE_HANDOFF_BUSY','DCE is handling other requests during handoff. Try again shortly.'],
  auth:['DCE_AUTHORIZATION_UNAVAILABLE','DCE could not verify authorization. Wait for the authority to recover.'],
  unavailable:['DCE_CORE_UNAVAILABLE','The Core could not complete the read. Try again shortly.'],
  cancelled:['DCE_HANDOFF_CANCELLED','The request was cancelled during handoff.'],
  blocked:['DCE_ROUTE_UNAVAILABLE','No admitted route is available. Check membership and access.']
};
export function handoffFailure(reason){
  return Response.json({error:'dce_handoff_unavailable'},{status:503,
    headers:{'cache-control':'no-store','x-dce-not-sent':reason}});
}
export function handoffToolError(rpc,response){
  if(response.status!==503)return null;
  const unsent=response.headers.get('x-dce-not-sent');
  const reason=unsent??response.headers.get('x-dce-read-failure');
  if(!Object.hasOwn(failures,reason))return null;
  const [error_code,message]=failures[reason];
  return Response.json({jsonrpc:'2.0',id:rpc.id,result:{isError:true,
    content:[{type:'text',text:error_code+'. '+message+(unsent?' Request not sent.':'')}],
    // Some MCP hosts normalize error_code to a generic category.
    structuredContent:{error_code,dce_reason:error_code,...(unsent?{dispatched:false}:{})}}},{headers:{'cache-control':'no-store'}});
}

// All other failures, particularly missing replies, must remain single-shot.
// A transport status alone is insufficient evidence of a refused read.
async function refusal(response){
  try{
    if(response.headers.get('content-type')?.split(';')[0].trim()!=='application/json')return 'unavailable';
    const bytes=await response.arrayBuffer();
    if(bytes.byteLength>1024)return 'unavailable';
    const body=JSON.parse(new TextDecoder().decode(bytes));
    if(!body||Object.keys(body).length!==1)return 'unavailable';
    if(body.error==='core_authority_unavailable')return 'core';
    if(body.error==='local_busy')return 'busy';
    if(['authorization_state_unavailable','local_authorization_unavailable'].includes(body.error))return 'auth';
  }catch{}
  return 'unavailable';
}

export async function dispatchCoreRead(request,{admit,dispatch,clock=Date.now,report=()=>{}}){
  const deadline=clock()+10000;
  // Check the exact body again at the dispatch boundary. The caller cannot
  // turn a workspace operation into a replayable call using a routing header.
  if(request.headers.has('x-codas-operation')||handoffHint(await request.clone().json())!=='core')
    return Response.json({error:'invalid_core_read'},{status:400});
  const backoff=[0,500,1500];
  let last;
  const deferred=()=>Response.json({error:'core_read_unavailable'},{status:503,
    headers:{'cache-control':'no-store','x-dce-read-failure':last}});
  for(let i=0;i<backoff.length;i++){
    const gate=await admit({deadline,notBefore:clock()+backoff[i]});
    if(gate)return last&&gate.headers.has('x-dce-not-sent')?deferred():gate;
    if(request.signal.aborted||clock()>=deadline)
      return last?deferred():handoffFailure(request.signal.aborted?'cancelled':'core');
    const response=await dispatch(request.clone());
    if(response.status!==503)return response;
    last=await refusal(response);
    report(last,i+1);
    if(last!=='core'&&last!=='busy')break;
  }
  return deferred();
}
