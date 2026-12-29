// Session-local admission. Only consume frames from the pinned Gateway WSS.
import {randomUUID} from 'node:crypto';
import {validMessageId,encodeWssMessage} from './dce-wss-protocol.js';
import {parseWorkspaceLiteCall,canRefreshAdmission} from './dce-workspace-tools.js';
import {collectFileReads} from './dce-read-group.js';
import {operationPattern} from './tpn-journal.js';
export function tpnTarget({node,live,authorize,prepare,observe,desktop=false,signedDigest,clock=Date.now,multipleReads=false}){
  const session=randomUUID(),seen=new Set();
  const canGroup=desktop===true&&multipleReads===true;
  let busy=false,waiting;
  async function receive(msg,sendControl){
    if(msg.type==='tpn-refreshed'){
      waiting?.(msg);
      return;
    }
    const {id,payload,digest,operation}=msg;
    let issued=msg.issued;
    const fresh=()=>{
      if(!live()||!Number.isSafeInteger(issued))return false;
      const now=clock();
      return now>=issued-500&&now<issued+2000&&now<msg.issued+5000;
    };
    if(msg.type!=='tpn-call'||msg.node!==node||session!==msg.session||!validMessageId(id)||seen.has(id))return;
    const respond=fields=>encodeWssMessage({type:'tpn-result',session,id,...fields});
    const refuse=reason=>respond({denied:true,...(desktop&&msg.admissionRefresh===1?{reason}:{})});
    if(seen.size>=4096)return refuse('capacity');
    seen.add(id);
    const call=parseWorkspaceLiteCall(payload,{multipleReads:canGroup});
    const grouped=call?.name==='read'&&call.args.additional_files;
    const registered=typeof operation==='string'&&operationPattern.test(operation);
    if(busy)return refuse('busy');
    if(!fresh())return refuse('arrival');
    if(!digest||!call||grouped&&!registered)return refuse('policy');
    busy=true;
    let started=false,reason='policy',asked=false;
    try{
      const began=clock(),timing={admit:0,prepare:0,backend:0,observe:0};
      const measure=async(key,fn)=>{
        const start=clock();
        try{return await fn();}finally{timing[key]+=Math.max(0,clock()-start);}
      };
      // Never revive an expired arrival or an execution. Keep the original
      // payload in this stack; a response can only refresh its timestamp.
      const refresh=async()=>{
        reason='expired';
        const now=clock(),limit=msg.issued+5000;
        if(started||asked||!desktop||!registered||!canRefreshAdmission(call)||
           msg.admissionRefresh!==1||typeof sendControl!=='function'||!live()||
           now<issued+2000||now>=limit)return false;
        asked=true;
        const challenge=randomUUID();
        const stamp=await new Promise(resolve=>{
          const finish=value=>{
            clearTimeout(timer);
            waiting=undefined;
            resolve(value);
          };
          const timer=setTimeout(()=>finish(null),limit-now);
          waiting=answer=>{
            if(answer.session!==session||answer.id!==id||answer.challenge!==challenge||
               answer.operation!==operation||answer.node!==node)return;
            finish(answer.denied===false&&answer.previous===issued&&
              Number.isSafeInteger(answer.issued)&&answer.issued>issued&&
              answer.issued<limit&&clock()<limit?answer.issued:null);
          };
          try{sendControl(encodeWssMessage({type:'tpn-refresh',id,session,node,operation,challenge,issued}));}
          catch{finish(null);}
        });
        if(stamp===null)return false;
        issued=stamp;
        return fresh();
      };
      const run=async rpc=>{
        const allowed=()=>measure('admit',()=>authorize(rpc,digest,operation));
        for(let pass=0;pass<2;pass++){
          reason='policy';
          if(!fresh()){reason='expired';return null;}
          if(!await allowed())return null;
          const execute=await measure('prepare',()=>prepare(rpc));
          if(typeof execute!=='function'){reason='backend';return null;}
          if(!fresh()){
            if(await refresh())continue;
            return null;
          }
          if(!await allowed())return null;
          if(!fresh()){
            if(await refresh())continue;
            return null;
          }
          started=true;
          const reply=await measure('backend',execute);
          if(!live()||reply?.id!==rpc.id)throw Error('Unverified target result');
          await measure('observe',()=>observe(rpc,reply));
          return reply;
        }
        return null;
      };
      const reply=grouped?await collectFileReads(payload,async rpc=>{
        const part=await run(rpc);
        if(!part)return null;
        if(part.jsonrpc!=='2.0'||part.error||!part.result)throw Error('Unverified file result');
        return part.result;
      }):await run(payload);
      if(!reply)return refuse(reason);
      if(!live())return respond({uncertain:true});
      if(!desktop||!operation)return respond({reply});
      timing.total=Math.max(0,clock()-began);
      return respond({reply,timing});
    }catch{return started?respond({uncertain:true}):refuse('exception');}
    finally{busy=false;}
  }
  return {join:encodeWssMessage({type:'tpn-join',session,desktop,signedDigest,
    ...(desktop?{admissionRefresh:1}:{}),...(canGroup?{readFiles:1}:{})}),receive};
}
