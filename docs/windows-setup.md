# Windows Agent Setup

> **v0.2 development branch:** the self-contained bundle now also installs a
> local Router, accessible on `http://127.0.0.1:17676`, regardless of whether
> the original Mac is online. Remote enrollment is optional. The current
> historical v0.1.x packages remain Agent-only. Check the chosen Windows
> release notes for its implementation and validation status.
> See [Distributed routing v0.2](distributed-routing.md) for peer configuration.

This guide connects a Windows computer to an already-running Codas-Router.
The Windows machine does not need an ngrok endpoint or inbound firewall rule.

## Recommended personal setup: self-contained bundle

Choose an explicitly labeled Windows release and download the asset listed on that release:

https://github.com/SeanWu089/Codas-Router/releases

Historical assets retain their original filenames; new source builds use Codas-Windows names. The repository-wide latest release may be a Mac component.

Transfer the Windows ZIP to Windows, extract it, then double-click INSTALL.cmd.

Public bundles do not embed a build machine's LAN address. The installer asks
for the Router URL when no private default was intentionally supplied. For a
private bundle, set `CODASSOL_ROUTER_URL` explicitly while packaging.

The bundle carries its own Windows Node 22 runtime, so the target PC does not
need Git, a global Node installation, or administrator-level npm changes.
DevSpace is installed privately under %LOCALAPPDATA%\CodasSol\Agent.

For DevSpace downloads, the installer first tries npmmirror with a temporary
per-command registry override, then the machine's existing npm/proxy
configuration, then the official npm registry. It does not permanently change
global registry or proxy settings.

The repository-based setup below remains available for development.

During installation, choose the workspace roots that Codas is allowed to
route to this machine. The recommended profile grants the current Windows user
profile plus fixed non-system drives. It does not grant the whole system drive
C:\ by default, and it does not automatically include removable or network
drives.

The installer writes the same root list to both DevSpace allowedRoots and the
Codas Agent configuration. This keeps the Router's advertised capabilities
aligned with the machine-local security boundary.

### Release notes

- v0.1.0: first Windows bundle. Existing DevSpace roots could remain out of
  sync with the roots advertised to the Router.
- v0.1.1: synchronized DevSpace and Agent roots and added explicit access
  profiles plus REPAIR-ROOT.cmd.
- v0.1.2: public bundles no longer embed the build machine's private LAN Router
  address. Private builds can intentionally prefill one with
  CODASSOL_ROUTER_URL.
- v0.1.3: public installer examples use neutral placeholders instead of
  test-machine-looking usernames or addresses.

The v0.1.0 root mismatch was fail-closed: DevSpace rejected paths outside its
configured roots rather than granting extra access.

## Build the bundle yourself

On macOS:

    ./scripts/package-windows-agent.sh

The output is dist/Codas-Windows-Agent.zip.

## Prerequisites

- Node.js 22 or newer
- Git for Windows
- network reachability from Windows to the Router URL

## 1. Prepare DevSpace

The setup script installs DevSpace if it is missing. If DevSpace has never been
initialized, the script launches `devspace init`.

For an Agent-only machine, choose **Coding Agents** rather than ChatGPT. The
machine does not need its own public URL or tunnel.

The setup script starts DevSpace from the Windows user profile directory when
port 7676 is not already running.

## 2. Enroll

On the Router machine, obtain:

- a Router URL reachable from Windows;
- the private pairing token.

Then run from PowerShell in a clone of this repository:

```powershell
.\scripts\windows\setup-agent.ps1 -RouterUrl "http://ROUTER-IP:17676"
```

The script prompts for the pairing token using hidden input so it does not need
to appear in PowerShell command history.

By default the Agent advertises the Windows user profile as its project root.
Override it with `-Roots` when a narrower root is preferred. Multiple roots
use `|` as the separator.

The pairing token is used only during enrollment and is not stored on Windows.
The Router issues a separate per-device Agent token.

## 3. Test in foreground

```powershell
cd "$env:USERPROFILE\Codas-Router"
node src\agent.js run
```

Keep this window open for the first cross-device test.

## 4. Optional autostart

After the first test succeeds:

```powershell
.\scripts\windows\install-autostart.ps1
```

This creates a Scheduled Task for the current Windows user and starts the Agent
at logon.

## Private state

Windows Agent state is stored under:

```text
%USERPROFILE%\.codassol\agent.json
```

It contains the device Agent token and local DevSpace OAuth material. Keep it
private and never commit it.


## Standalone DCE on Windows with Owner V2

Use the dedicated DCE shortcut. This client reads the existing local selection and a verified shared-WSS membership. Its credentials and port are separate from the legacy Agent. An operator can provision an explicit `workspaceAuthorizationMode` of `owner-v2`. The workspaces selected in Windows must exactly match the profile and the signed current decision. The V2 path checks the online Owner authority before enabling tools. A missing or stale V2 decision cannot fall back to a V1 file. Older V1 profiles still require their original signed grant.

Confirm the scope and allow the current access session. Commands run with the Windows account's permissions. Hiding the window leaves the authorized session active. Closing access prevents new work. An until-revoked Owner grant remains valid across sessions but does not start a session on boot.

To check the connection, open the intended folder by device, run `hostname`, then invoke a saved script on one command line, for example `python -X utf8 "test folder\check.py" "two words"`. Send multi-line code as a file. The CMD receiver rejects raw multi-line commands to avoid dropping later lines. If opening a checkout is intermittent, check the system time status and gateway reachability. V2 uses fresh HTTPS status reads to calibrate its own timers. A failed clock or authorization check blocks new work. Never retry a command with an unknown outcome without checking its result first.

### One-time Owner session

When an operator has already provisioned an until-revoked V2 grant, a fresh standalone host can request separate one-time Owner confirmation. Confirm the device, fingerprint, exact paths and challenge in the Owner dialog. The public workspace service cannot request or grant this consent. An operator must use a separate authenticated channel for the request and reply. Do not put signatures in command lines or logs. The local handoff expires after 90 seconds. The idle request expires after seven minutes. The worker checks live authorization at activation and the normal workspace policy continues to apply. Stop access from the dedicated Windows client. A new start needs new consent. The previous signed response cannot reopen the host.

### Windows script checks

Keep the original workspace and session IDs when collecting long script output. Pass an empty string to poll and send input only once. A running notification requires follow-up until a final exit code is available. If the transport reports an uncertain outcome, check an output file before considering another run.

On a machine using a legacy code page, use a UTF-8-capable child process to display paths. These examples change only the command being run.

~~~cmd
python -X utf8 -c "import os; print(os.getcwd())"
chcp 65001 >nul && cmd.exe /d /c cd
powershell.exe -NoLogo -NoProfile -NonInteractive -Command "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); (Get-Location).Path"
~~~

PowerShell execution policy still applies to script files. The Windows adapter leaves it unchanged.
