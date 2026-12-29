import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");

test("Codas links and package metadata point to the same repository", () => {
  const pkg = JSON.parse(source("package.json"));
  assert.equal(pkg.name, "codas");
  assert.equal(pkg.private, true);
  assert.equal(pkg.repository, "github:SeanWu089/Codas");
  assert.match(source("README.md"), /^# Codas$/m);
  assert.match(source("README.md"), /git clone https:\/\/github\.com\/SeanWu089\/Codas\.git\ncd Codas\n/);
  for (const file of ["README.md", "SECURITY.md", "docs/windows-setup.md", "docs/git-workflow.md", "docs/todos.md"]) {
    assert.doesNotMatch(source(file), /SeanWu089\/Codas(?:Sol)?-Router/i);
  }
});

test("macOS shows Codas and retains the installed identity and login path", () => {
  const build = source("scripts/mac/menu-app/build.sh");
  assert.match(build, /<key>CFBundleDisplayName<\/key><string>Codas<\/string>/);
  assert.match(build, /<key>CFBundleIdentifier<\/key><string>com\.codassol\.mac<\/string>/);
  assert.match(source("scripts/mac/menu-app/install-menu.py"), /Applications\/Codas-mac\.app/);
  assert.match(source("scripts/mac/menu-app/DeviceStatusDots.swift"), /"Codas · "/);
});

test("Windows enrollment and autostart resolve the same checkout without changing the task identity", () => {
  const setup = source("scripts/windows/setup-agent.ps1");
  const autostart = source("scripts/windows/install-autostart.ps1");
  for (const script of [setup, autostart]) {
    assert.match(script, /Join-Path \$PSScriptRoot "resolve-checkout\.ps1"/);
    assert.match(script, /\$RepoDir = Resolve-CodasCheckout/);
  }
  assert.match(setup, /git clone "https:\/\/github\.com\/SeanWu089\/Codas\.git"/);
  assert.match(autostart, /-not \$PSBoundParameters\.ContainsKey\('RepoDir'\)/);
  assert.match(autostart, /\$TaskName = "CodasSol Agent"/);
  assert.match(source("scripts/windows/resolve-checkout.ps1"), /@\("Codas", "Codas-Router", "CodasSol-Router"\)/);
});
