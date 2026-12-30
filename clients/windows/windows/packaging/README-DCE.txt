Codas for Windows — standalone preview

This x64 package includes the Flutter UI, detached runtime, Node, the routing service,
signed membership and election components, WSS transport, and DevSpace.
It is independent of the development environment and does not need a separate
Node, Flutter, Git or DevSpace installation.

For a new PC, choose Create pairing request in the app. Confirm locally
before sending Codas-device-request.json privately to your network owner.
It contains public enrollment data including the PC name and Desktop path.
Owner review, gateway registration, signed membership import and workspace
approval are separate operator steps. Setup grants no access by itself.
Do not copy keys or an existing device profile from another PC.

Select Open Codas when I sign in to launch the visible app for this user.
Existing one-session approvals still expire on exit. Only a separate signed
Owner V2 login decision for this Windows account and Desktop can restore
access. Each login requires a successful online check. Turning access off
removes that decision, including while offline. Disable Codas in Windows
Startup Apps to stop launching the UI. Uninstall removes login consent.
Authorized clients can edit Desktop and run programs as this user. The
workspace is not a sandbox. Revoke access via Owner V2 or turn it off here.
DCE uses loopback 29776, separate from the legacy Agent on 29676.
Stop an active DCE instance before upgrading. Do not stop the legacy agent.

On the updated DCE gateway, requests to a busy desktop wait in order for up
to 15 seconds before dispatch. DCE_TARGET_BUSY means this request was not
sent. If an operation has an unknown outcome, check its result before running
it again. An active session can use this gateway change without a reinstall.

Standalone.7 can request one fresh authorization when an on-time checkout,
command or empty poll expires during local checks. This requires a compatible
gateway. Normal requests keep one command frame. A rejected or uncertain
execution is never sent again. Lost replies after launch still require
checking the original session or the effects of the script.

This is an unsigned acceptance build. Live full
remote tool parity and actual installed-client takeover remain separate gates.
