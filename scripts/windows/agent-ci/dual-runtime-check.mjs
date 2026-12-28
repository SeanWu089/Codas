// Run on Windows with the packaged node.exe, pass the DCE runtime directory.
// Requires a healthy legacy backend. Uses only temporary synthetic data.
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,realpath,mkdir} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const rt=await realpath(process.argv[2]);
const load=n=>import(pathToFileURL(path.join(rt,n)).href);
const {runtimeLayout}=await load('runtime-session.mjs');
const {startManagedBackend}=await load('managed-backend.mjs');
const {DevSpaceLocalOAuth}=await load('core/src/devspace-local-auth.js');
const {parseMcpResponseBody}=await load('network-router/src/mcp-routing.js');
const layout=await runtimeLayout();
assert.equal(layout.dce,true);
assert.equal(layout.port,29776);
assert.equal(layout.folder,'CodasWindowsDceRuntime');
assert.equal(layout.stateFolder,'CodasWindowsDce');
const listener=port=>execFileSync('netstat.exe',['-ano','-p','tcp'],{encoding:'utf8'}).split(/\r?\n/).map(l=>l.trim().split(/\s+/)).find(x=>x[1]==='127.0.0.1:'+port&&x[2]==='0.0.0.0:0')?.at(-1);
const old=listener(29676);assert.ok(old);assert.equal(listener(layout.port),undefined);
const health=async p=>assert.equal((await (await fetch('http://127.0.0.1:'+p+'/healthz',{redirect:'error',signal:AbortSignal.timeout(4000)})).json()).ok,true);
await health(29676);
const temp=await mkdtemp(path.join(await realpath(os.tmpdir()),'codas-dual-'));
const root=path.join(temp,'workspace');
let backend;
try{
  await mkdir(root);await writeFile(path.join(root,'check.txt'),'parallel-check-ok');
  backend=await startManagedBackend({stateDir:path.join(temp,layout.stateFolder,'state-v3'),root,port:layout.port,runtime:rt});
  const pid=listener(layout.port);assert.ok(pid&&pid!==old);
  await health(29676);await health(layout.port);
  const baseUrl='http://127.0.0.1:'+layout.port;
  const client=new DevSpaceLocalOAuth({baseUrl,ownerTokenPath:backend.authFile});
  const headers={'content-type':'application/json',accept:'application/json, text/event-stream'};
  const denied=await fetch(baseUrl+'/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:0,method:'ping'})});
  assert.equal(denied.status,401);
  let id=0;
  async function call(name,args){
    const res=await client.authorizedFetch('/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}})});
    const body=parseMcpResponseBody(res.headers.get('content-type'),Buffer.from(await res.arrayBuffer()));
    return Array.isArray(body)?body.find(x=>x.id===id):body;
  }
  const open=await call('open_workspace',{path:root,mode:'checkout'});
  const workspace_id=open.result?.structuredContent?.workspace_id;assert.ok(workspace_id);
  const read=await call('read',{workspace_id,path:'check.txt'});assert.ok(JSON.stringify(read.result).includes('parallel-check-ok'));
  const cmd=await call('exec_command',{workspace_id,cmd:'hostname'});assert.equal(cmd.result?.structuredContent?.exit_code,0);
  assert.ok(JSON.stringify(cmd.result).toLowerCase().includes(os.hostname().toLowerCase()));
  const outside=await call('open_workspace',{path:temp,mode:'checkout'});assert.ok(outside.error||outside.result?.isError);
  console.log('PASS simultaneous backends, distinct PIDs, anonymous denial, open, read, hostname, parent denied');
}finally{if(backend)await backend.close(); await rm(temp,{recursive:true,force:true,maxRetries:5});}
assert.equal(listener(layout.port),undefined);
assert.equal(listener(29676),old);
await health(29676);
console.log('PASS DCE stopped independently; Agent PID and health unchanged');
