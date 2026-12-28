import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

// Run with CODAS_TEST_HANDOFF=1. Two enrolled peers share the actual SQLite
// journal. No public endpoint or real installation credentials are used.
export async function exerciseHandoff({a,b,coords,connect,action,call,workspace,signedPins,mf,domain,publicToken}){
  const seen=[],session=randomUUID(),checkout={path:workspace,device_id:b,mode:'checkout'};
  const slow=process.env.CODAS_HANDOFF_TIMING==='observed';
  const invoke=async(name,args={},modern=false,token=publicToken)=>{
    const id=randomUUID(),params={name,arguments:args},method='tools/call';
    const version='2026-07-28';
    if(modern)params._meta={'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}};
    const body=JSON.stringify({jsonrpc:'2.0',id,method,params});
    const start=performance.now();
    const res=modern?await mf.dispatchFetch(domain+'/mcp',{method:'POST',headers:{
      authorization:'Bearer '+publicToken,'content-type':'application/json',
      'mcp-protocol-version':version,'mcp-method':method,'mcp-name':name},body}):await call(token,body);
    const data=await res.json();
    if(res.ok){assert.equal(data.id,id);if(modern)assert.equal(data.result.resultType,'complete');}
    return {status:res.status,body:data,ms:Math.round(performance.now()-start)};
  };
  const old=await action(b,'acquire',{...coords,observedEpoch:0});
  let core,peer;
  try{
    const status=invoke('codas_dce_status',{},true);
    const expiredRead=invoke('codas_list_devices',{},false,publicToken+'-core');
    await delay(slow?2164:110);
    assert.equal(await action(b,'release',{claim:old}),true);
    core=await connect(a);
    let verified=false;
    core.addEventListener('message',({data})=>{
      const m=JSON.parse(data);
      if(m.type==='control-result'){verified=m.ok&&m.result===true;return;}
      if(m.type!=='request')return;
      assert.equal(verified,true,'request arrived before this Core verified its lease');
      const req=JSON.parse(Buffer.from(m.body,'base64'));
      seen.push(req.params.name);
      const result={content:[{type:'text',text:'ready'}],structuredContent:{epoch:m.route.epoch}};
      core.send(JSON.stringify({type:'result',id:m.id,route:m.route,response:{
        status:200,headers:{'content-type':'application/json'},
        body:Buffer.from(JSON.stringify({jsonrpc:'2.0',id:req.id,result})).toString('base64')}}));
    });
    core.accept();
    const claim=await action(a,'acquire',{...coords,observedEpoch:old.epoch});
    assert.equal(claim.epoch,old.epoch+1);
    assert.equal(await action(b,'release',{claim:old}),false);
    await delay(slow?3600:180);
    core.send(JSON.stringify({type:'control-read',id:randomUUID(),action:'verify-state',
      payload:{...coords,observedEpoch:claim.epoch,claim}}));
    const first=await status;
    assert.equal((await expiredRead).status,401);
    const opening=invoke('open_workspace',checkout);
    const expiredOpen=invoke('open_workspace',checkout,false,publicToken+'-checkout');
    await delay(slow?2940:110);
    peer=await connect(b);
    peer.addEventListener('message',({data})=>{
      const m=JSON.parse(data);
      if(m.type!=='tpn-call')return;
      assert.equal(m.node,b);assert.equal(m.session,session);
      if(m.payload.params.name==='exec_command'){
        seen.push('exec_command');peer.close(1000,'disconnect after delivery');peer=null;return;
      }
      assert.deepEqual(m.payload.params.arguments,checkout);
      seen.push(m.payload.params.name);
      peer.send(JSON.stringify({type:'tpn-result',session,id:m.id,reply:{
        jsonrpc:'2.0',id:m.payload.id,result:{content:[{type:'text',text:'Opened workspace demo.'}],
          structuredContent:{workspace_id:'demo'}}}}));
    });
    peer.accept();
    await delay(slow?5310:150);
    peer.send(JSON.stringify({type:'tpn-join',session,desktop:true,signedDigest:signedPins[b].digest}));
    const second=await opening;
    assert.equal((await expiredOpen).status,401);
    console.log(JSON.stringify({core:first.status,error:first.body.error,coreMs:first.ms,
      checkout:second.status,targetError:second.body.error,targetMs:second.ms,seen}));
    assert.equal(first.status,200);
    assert.equal(first.body.result.structuredContent.epoch,claim.epoch);
    assert.equal(second.status,200);
    assert.equal(second.body.result.structuredContent.workspace_id,'tpn_demo');
    assert.equal(second.body.result.structuredContent.tpn_route,'direct');
    assert.deepEqual(seen,['codas_dce_status','open_workspace']);
    assert.equal((await invoke('codas_list_devices')).body.result.structuredContent.epoch,claim.epoch);
    assert.deepEqual(seen,['codas_dce_status','open_workspace','codas_list_devices']);
    const lost=await invoke('exec_command',{workspace_id:'tpn_demo',cmd:'echo once'});
    assert.equal(lost.status,502);
    assert.equal(lost.body.error,'upstream_outcome_unknown');
    assert.equal(seen.filter(n=>n==='exec_command').length,1);
    const blocked=await invoke('exec_command',{workspace_id:'tpn_demo',cmd:'echo once'});
    assert.equal(blocked.status,503);
    assert.equal(blocked.body.error,'tpn_target_unavailable');
    assert.ok(blocked.ms<2000);
    if(process.env.CODAS_HANDOFF_TIMEOUT==='1'){
      const offline=invoke('open_workspace',checkout,true);
      core.close(1000,'no successor');core=null;
      await delay(80);
      const noCore=invoke('codas_dce_status');
      for(const [res,code] of [[await offline,'DCE_TARGET_UNAVAILABLE'],[await noCore,'DCE_CORE_SWITCHING']]){
        assert.equal(res.status,200);assert.equal(res.body.result.isError,true);
        assert.deepEqual(res.body.result.structuredContent,{error_code:code,dce_reason:code,dispatched:false});
        assert.ok(res.ms>=9900&&res.ms<11500);
        console.log(JSON.stringify({timeout:code,ms:res.ms}));
      }
    }
    assert.deepEqual(seen,['codas_dce_status','open_workspace','codas_list_devices','exec_command']);
    console.log(JSON.stringify({result:'PASS',handoff:true,expired:2,commands:1,replays:0}));
  }finally{peer?.close(1000,'done');core?.close(1000,'done');}
}
