import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

test('Windows Workspace Lite build, installer and published artifact share one version',async()=>{
  const read=file=>readFile(file,'utf8');
  const root='clients/windows/windows/packaging/';
  const [build,setup,workflow]=await Promise.all([
    read(root+'build-agent.ps1'),read(root+'CodasWindowsAgent.iss'),
    read('.github/workflows/windows-dce-workspace-tools.yml')]);
  const version='0.2.0-dce-standalone.6';
  const name='Codas-Windows-DCE-0.2.0-standalone.6-x64-Setup';
  assert.ok(build.includes("if ($DceWorkspaceTools) { '"+version+"' }"));
  assert.ok(build.includes('if ($DceWorkspaceTools) { 16 }'));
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
  assert.ok(workflow.includes("$manifest.version -ne '"+version+"'"));
});
