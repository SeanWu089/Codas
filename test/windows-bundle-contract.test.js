import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Windows package includes an independent Router and offline setup option", async () => {
  const packageScript = await readFile("scripts/package-windows-agent.sh", "utf8");
  const installer = await readFile("scripts/windows/bundle/install.ps1", "utf8");
  const autostart = await readFile("scripts/windows/bundle/install-autostart.ps1", "utf8");
  const startup = await readFile("scripts/windows/runtime/start-router.ps1", "utf8");
  const devspaceStartup = await readFile("scripts/windows/runtime/start-devspace.ps1", "utf8");

  assert.match(packageScript, /src\/\*\.js/);
  assert.match(packageScript, /runtime\/start-router\.ps1/);
  assert.match(installer, /\[switch\]\$SkipEnrollment/);
  assert.match(installer, /Connect to another Codas host now/);
  assert.match(installer, /127\.0\.0\.1:17676/);
  assert.match(installer, /_codassol\/peer\/info/);
  assert.match(installer, /\(\[string\]\$prefill\)\.Trim\(\)/,
    "empty private Router URL files must not crash the Windows installer");
  assert.match(autostart, /TaskName "CodasSol Router"/);
  assert.match(startup, /CODASSOL_LOCAL_DEVICE_ID/);
  assert.match(startup, /CODASSOL_LOCAL_ROOTS/);
  assert.match(startup, /"127\.0\.0\.1"/);
  for (const script of [installer, devspaceStartup]) {
    assert.match(script, /@waishnav\\devspace\\dist\\cli\.js/,
      "both installer and autostart must use DevSpace's published dist entrypoint");
    assert.doesNotMatch(script, /\\\.bin\\devspace\.cmd/,
      "npm-generated command shim is not a reliable Windows entrypoint");
    assert.match(script, /& \$NodeExe \$DevSpaceCli/);
  }
  assert.match(installer, /& \$NodeExe \$DevSpaceCli init/);
  assert.match(devspaceStartup, /& \$NodeExe \$DevSpaceCli serve/);
  assert.match(installer, /Stop-ScheduledTask -TaskName \$taskName/,
    "upgrade must stop old scheduled tasks before replacing the private runtime");
  assert.match(installer, /\.ExecutablePath -eq \$NodeExe/,
    "upgrade must only stop Node processes belonging to the private installation");
  assert.match(startup, /\(\[string\]\(Get-Content \$RootsFile -Raw\)\)\.Trim\(\)/,
    "empty roots files should fail with an actionable error, not a null-method exception");
});

test('Windows DCE packages the context policy and uses canonical device discovery', async () => {
  const pack=await readFile('clients/windows/windows/packaging/build-agent.ps1','utf8');
  const backend=await readFile('clients/windows/runtime/managed-backend.mjs','utf8');
  const policy=await readFile('clients/windows/runtime/desktop-policy.mjs','utf8');
  const installer=await readFile('clients/windows/windows/packaging/CodasWindowsAgent.iss','utf8');
  assert.ok(pack.includes("'workspace-context.mjs'") && backend.includes('./workspace-context.mjs'));
  assert.match(policy, /'codas_list_devices'/);
  assert.deepEqual([...new Set(policy.match(/[a-z]+_list_devices/g))],['codas_list_devices']);
  const output=installer.match(/#define OutputName "([^"]+)"/)[1];
  assert.ok(pack.includes(output+'.exe'));
  assert.ok(pack.includes('..\\shared\\runtime\\workspace-context.mjs'));
  assert.match(await readFile('clients/windows/runtime/workspace-context.mjs','utf8'), /shared\/runtime\/workspace-context/);
});

test('DCE build, installer and renderer agree on the isolated channel',async()=>{
  const base='clients/windows/';
  const read=p=>readFile(base+p,'utf8');
  const [pack,installer,main,renderer]=await Promise.all([
    'windows/packaging/build-agent.ps1','windows/packaging/CodasWindowsAgent.iss',
    'windows/runner/main.cpp','lib/agent_desktop.dart'].map(read));
  const cmake=await read('windows/runner/CMakeLists.txt');
  const tray=await read('windows/runner/flutter_window.cpp');
  assert.ok(pack.includes('--dart-define=CODAS_DCE_STANDALONE=true'));
  assert.ok(cmake.includes(Buffer.from('CODAS_DCE_STANDALONE=true').toString('base64')));
  assert.ok(cmake.includes('PRIVATE CODAS_DCE_STANDALONE=1'));
  assert.ok(main.includes('#if defined(CODAS_DCE_STANDALONE)'));
  assert.match(tray, /#define CODAS_TRAY_NAME L"Codas"/);
  assert.ok(tray.includes('wcscpy_s(data.szTip, CODAS_TRAY_NAME)'));
  assert.ok(pack.includes('DCE renderer identity mismatch'));
  assert.ok(main.includes('CodasWindowsDce-UI-v1')&&installer.includes('CodasWindowsDce-UI-v1'));
  assert.ok(pack.includes('backendPort = $(if ($DceStandalone) { 29776 } else { 29676 })'));
  for(const mode of ['attach','start','stop'])assert.ok(renderer.includes("'"+mode+"', _runtimeChannel"));
});

test('Codas displays one name while preserving standalone activation and shortcuts', async () => {
  const read = path => readFile('clients/windows/windows/' + path, 'utf8');
  const main = await read('runner/main.cpp');
  const installer = await read('packaging/CodasWindowsAgent.iss');
  const resources = await read('runner/Runner.rc');
  const primary = main.indexOf('FindWindowW(L"CODAS_WINDOWS_AGENT_WINDOW", window_title)');
  const fallback = main.indexOf('FindWindowW(L"CODAS_WINDOWS_AGENT_WINDOW", L"Codas DCE")');
  assert.match(main, /CodasWindowsDce-UI-v1";\s+constexpr auto window_title = L"Codas";/);
  assert.ok(primary > main.indexOf('mutex_status == ERROR_ALREADY_EXISTS'));
  assert.ok(primary < fallback && fallback < main.indexOf('PostMessageW(existing, kCodasActivateExisting'));
  assert.match(resources, /VALUE "ProductName", "Codas"/);
  assert.match(resources, /VALUE "OriginalFilename", "CodasWindowsAgent.exe"/);
  const standalone = installer.split('#elif defined NetworkOnboardingPreview')[0];
  for (const item of ['AppName "Codas"', 'ShortcutName "Codas"', 'AppFolder "CodasWindowsDce"',
    'AppIdentity "9CEBC9D8-304B-4E56-A4A0-43B9FBF25A7A"']) {
    assert.ok(standalone.includes(item), item);
  }
  assert.ok(installer.includes("not FileExists(AddBackslash(Folder) + 'Codas.lnk')"));
  assert.ok(installer.includes("not FileExists(AddBackslash(Folder) + 'Codas DCE.lnk')"));
  assert.equal((installer.match(/Check: CodasLinkAvailable/g) || []).length, 3);
  const workflow = await readFile('.github/workflows/windows-dce-workspace-tools.yml', 'utf8');
  assert.equal((workflow.match(/repository: SeanWu089\/Codas$/gm) || []).length, 2);
  assert.ok(!workflow.includes('SeanWu089/Codas-Router'));
});
