// Workerd integration fixture. NEVER deploy this module: the OAuth binding
// deliberately recognizes synthetic tokens and no actual owner identity.
import worker,{CodasDceJournal} from '../../deploy/cloudflare-dce/worker.js';
export {CodasDceJournal};
export class FixtureOAuth {
  constructor(ctx,env){this.env=env;}
  checked=new Set();
  fetch(req){
    const route=new URL(req.url).pathname;
    const header=req.headers.get('authorization'),normal='Bearer '+this.env.FIXTURE_PUBLIC_TOKEN;
    const once=this.env.FIXTURE_HANDOFF==='1'&&[normal+'-core',normal+'-checkout'].includes(header);
    const ok=['/internal/tpn-status','/oauth/token-status'].includes(route)&&
      (header===normal||once&&!this.checked.has(header));
    if(once)this.checked.add(header);
    return Response.json({active:ok,connectorClient:ok&&this.env.DCE_TPN_CONNECTOR==="plugin-v1",
      desktopClient:ok&&this.env.DCE_TPN_CLIENT==="desktop-v1"&&!this.env.DCE_TPN_CONNECTOR,
      affinity:ok&&route==='/internal/tpn-status'?'a'.repeat(64):undefined,
      ...(ok&&this.env.FIXTURE_TOKEN_STATUS?JSON.parse(this.env.FIXTURE_TOKEN_STATUS):{})},{status:ok?200:401});
  }
}
export default worker;
