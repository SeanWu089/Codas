// Members send a ping every 15 seconds and fence after 45 seconds without
// a pong. A network loss can leave a hibernating server socket OPEN.
const idleLimitMs = 45_000;

// Only used after authentication and live membership checks, inside a single
// synchronous upgrade turn. Never displace an active lease or ambiguous peer.
export function retireIdlePredecessor(ctx,id,verifier,activeCore,onClose,now=Date.now()){
  const open=()=>ctx.getWebSockets(id).filter(s=>s.readyState===1);
  const prior=open();
  if(!prior.length)return true;
  if(prior.length!==1||activeCore===id||!Number.isSafeInteger(now)||now<=0)return false;
  const ws=prior[0];
  try{
    const a=ws.deserializeAttachment();
    if(a?.nodeId!==id||a.verifier!==verifier||typeof ctx.getWebSocketAutoResponseTimestamp!=='function')return false;
    const stamp=ctx.getWebSocketAutoResponseTimestamp(ws);
    const samples=[];
    if(stamp!=null)samples.push(stamp.getTime());
    if(a.lastFrameAt!==undefined)samples.push(a.lastFrameAt);
    if(!samples.length){
      // A pre-upgrade socket may never have sent its first ping. Start a
      // full observation window instead of assuming a missing date is old.
      ws.serializeAttachment({...a,lastFrameAt:now});
      return false;
    }
    if(!samples.every(t=>Number.isSafeInteger(t)&&t>0&&now-t>idleLimitMs))return false;
    ws.close(1001,'heartbeat expired');
    if(ws.readyState===1)return false;
    // Drop old handles and finish pending calls as unknown before admitting
    // a fresh socket. No session, approval or operation is copied or replayed.
    onClose(ws);
    return open().length===0;
  }catch{return false;}
}
