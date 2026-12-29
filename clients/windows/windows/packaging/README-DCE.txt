Codas DCE for Windows — internal preview

This x64 package includes the Flutter UI, detached runtime, Node, DCE Router,
signed membership and election components, WSS transport, and DevSpace.
It is independent of the development environment and does not need a separate
Node, Flutter, Git or DevSpace installation.

This migration candidate adopts an explicitly selected existing owner-approved
DCE identity. It does not create a network or fall back to legacy SSE. The
original keys, signed membership and observation floor remain local and intact.
Fresh-device onboarding is not yet implemented by this candidate.

The legacy Agent uses loopback 29676. DCE uses 29776, a separate tray icon,
private session record and backend state. Only one process may own the selected
DCE identity. Stop an earlier DCE instance before upgrading it. Keep the legacy
Agent running. Access requires a current workspace authorization and an
explicit start for this session. With Owner V2 the owner can revoke access.
A remote start needs a fresh, single-use confirmation signed by the owner
for this device and these exact roots. Stopping access requires a new start.
No automatic launch, service termination, credential copying or permission
expansion is performed by Setup. The local access grant and existing workspace
boundaries still apply. The workspace is not an operating-system sandbox.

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
