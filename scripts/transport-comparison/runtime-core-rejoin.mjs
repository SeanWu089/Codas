import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

// A replacement process can join with the same device identity without
// possessing the previous process's fencing claim. Then the successor can
// prove that it owns the lease before its local Router starts serving.
export async function exerciseRejoin({a,b,coords,connect,action,call,publicToken}){
  const hits=[],denials=[],ready=[];
  let refuse=0;
  const read=async(name,token=publicToken)=>{
    const id=randomUUID();
    const response=await call(token,JSON.stringify({jsonrpc:'2.0',method:'tools/call',id,params:{name,arguments:{}}}));
    const body=await response.json();
    if(response.ok)assert.equal(body.id,id);
    return {status:response.status,code:body.error,epoch:body.result?.structuredContent?.epoch};
  };
  async function attach(node,stale=false){
    const ws=await connect(node);
    ws.addEventListener('message',({data})=>{
      const m=JSON.parse(data);
      if(m.type!=='request')return;
      const {id,params}=JSON.parse(Buffer.from(m.body,'base64'));
      assert.ok(['codas_dce_status','codas_list_devices'].includes(params.name));
      hits.push({node,id,frame:m.id});
      const reject=stale||refuse>0;
      if(!stale&&reject)refuse--;
      if(reject)denials.push(id);else ready.push(id);
      const body=reject?{error:'core_authority_unavailable'}:
        {jsonrpc:'2.0',id,result:{content:[{type:'text',text:'ready'}],structuredContent:{epoch:m.route.epoch}}};
      ws.send(JSON.stringify({type:'result',id:m.id,route:m.route,response:{status:reject?503:200,
        headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify(body)).toString('base64')}}));
    });
    ws.accept();return ws;
  }
  const old=await action(b,'acquire',{...coords,observedEpoch:0});
  const prove=async(node,claim)=>assert.equal(await action(node,'verify-state',{...coords,observedEpoch:claim.epoch,claim}),true);
  await prove(b,old);await prove(b,old);
  const stale=await attach(b,true);
  let successor;
  try{
    const first=read('codas_dce_status');
    await delay(210);
    assert.equal(await action(b,'release',{claim:old}),true);
    successor=await attach(a);
    const next=await action(a,'acquire',{...coords,observedEpoch:old.epoch});
    await prove(a,next);
    const one=await first;
    refuse=2;
    const two=await read('codas_list_devices');
    console.log(JSON.stringify({one,two,staleHits:hits.filter(h=>h.node===b).length,refused:denials.length,ready:ready.length}));
    assert.equal(hits.some(h=>h.node===b),false);
    assert.equal(one.status,200);assert.equal(one.epoch,next.epoch);
    assert.equal(two.status,200);assert.equal(two.epoch,next.epoch);
    assert.equal(new Set(hits.map(x=>x.frame)).size,hits.length);
    assert.equal(new Set(ready).size,2);assert.equal(ready.length,2);
    assert.deepEqual(denials,[ready[1],ready[1]]);
    refuse=1;
    const expired=await read('codas_dce_status',publicToken+'-core');
    assert.equal(expired.status,401);assert.equal(ready.length,2);assert.equal(denials.length,3);
    console.log(JSON.stringify({result:'PASS',replacedSocket:true,revokedWhileBusy:true}));
  }finally{stale.close(1000,'done');successor?.close(1000,'done');}
}
