import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

test('Windows Workspace Lite build, installer and published artifact share one version',async()=>{
  const read=file=>readFile(file,'utf8');
  const root='clients/windows/windows/packaging/';
  const [build,setup,workflow]=await Promise.all([
    read(root+'build-agent.ps1'),read(root+'CodasWindowsAgent.iss'),
    read('.github/workflows/windows-dce-workspace-tools.yml')]);
  const version='0.2.0-dce-standalone.8';
  const name='Codas-Windows-DCE-0.2.0-standalone.8-x64-Setup';
  assert.ok(build.includes("if ($DceWorkspaceTools) { '"+version+"' }"));
  assert.ok(build.includes('if ($DceWorkspaceTools) { 18 }'));
  assert.ok(build.includes("'"+name+".exe'"));
  assert.ok(setup.includes('#define AppVersion "'+version+'"'));
  assert.ok(setup.includes('#define OutputName "'+name+'"'));
  for(const ext of ['.exe','.exe.sha256']){
    assert.ok(workflow.split(/\r?\n/).some(line=>line.trim()==='clients/windows/dist/'+name+ext));
  }
  for(const file of ['dce-gateway-clock','dce-workspace-access','dce-owner-session']){
    assert.ok(build.includes("'"+file+".mjs'"));
    assert.ok(workflow.includes("'"+file+".mjs'"));
    assert.ok(workflow.includes('clients/windows/runtime/test/'+file+'.test.mjs'));
  }
  assert.ok(workflow.includes('clients/windows/runtime/test/session-reader.test.mjs'));
  assert.ok(workflow.includes('test/tpn-queue.test.js'));
  assert.equal(workflow.split('test/tpn-admission.test.js').length-1,2);
  for(const file of ['tpn-target','tpn-broker','dce-wss-member','dce-workspace-tools']){
    assert.ok(workflow.includes("'network-router/src/"+file+".js'"));
  }
  assert.ok(workflow.includes("$manifest.version -ne '"+version+"'"));
});

test('the pinned Router supplies its own list tool while the current client keeps canonical discovery',async()=>{
  const {addRouterTools}=await import('../src/mcp-device-tools.js');
  const advertised=addRouterTools({result:{tools:[]}}).result.tools;
  assert.deepEqual(advertised.map(t=>t.name),['codas_list_devices']);
  const check=await readFile('scripts/windows/agent-ci/router-contract.mjs','utf8');
  assert.ok(check.includes("path.join(source,'src/mcp-device-tools.js')"));
  assert.ok(check.includes('addRouterTools({result:{tools:[]}})'));
  assert.ok(check.includes("await call(deviceList,{})"));
  assert.doesNotMatch(check,/call\('codas(?:sol)?_list_devices'/);
  assert.ok(check.includes("assert.equal(localToolCalls,0,"));
  const workflow=await readFile('.github/workflows/windows-dce-workspace-tools.yml','utf8');
  assert.ok(workflow.includes('clients/windows/runtime/test/dce-native-storage.test.mjs'));
});
