import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const text = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");

test("Codas help advertises every command without changing existing scripts", () => {
  const { scripts } = JSON.parse(text("package.json"));
  const path = fileURLToPath(new URL("../src/router-cli.js", import.meta.url));
  const help = execFileSync(process.execPath, [path, "--help"], { encoding: "utf8" });
  assert.match(help, /^Codas CLI/);
  assert.doesNotMatch(help, /npm run router:/);
  for (const key of ["init", "lan", "agents", "pairing-token", "peer-token", "admin-token"]) {
    assert.equal(scripts["codas:" + key], "node src/router-cli.js " + key);
    assert.equal(scripts["codas:" + key], scripts["router:" + key]);
    assert.ok(help.includes("npm run codas:" + key));
  }
});

test("Codas labels leave role IDs and Windows setup parameters compatible", () => {
  const panel = text("scripts/mac/menu-app/DevicePanelView.swift");
  assert.match(panel, /model\.local\.kind == "router" \? "CODAS HOST" : "AGENT"/);
  assert.match(panel, /Text\("CODAS ADDRESS"\)/);
  assert.doesNotMatch(panel, /"(CURRENT )?ROUTER"/);
  const setup = text("scripts/windows/setup-agent.ps1");
  assert.match(setup, /\[Alias\('CodasUrl'\)\]\s+\[string\]\$RouterUrl,/);
  assert.ok(text("docs/windows-setup.md").includes("-CodasUrl "));
});
