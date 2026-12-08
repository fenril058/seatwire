# Reuse only agmsg's two notification I/O modules

Status: accepted.
Decided in commit 84b4484 (2026-10-30); recorded on 2026-12-08.

agmsg (https://github.com/fujibee/agmsg) has notification I/O for the Codex queue and the Claude Code messaging socket.
At commit `7082fc03f3a6e3f8d5375bb07bec6b39a674a79b`, that I/O is separate from its channel state machines.
The state machines depend on install.db, role-session files, bridge state and operation generations.
Its SessionStart scripts capture the profile and thread or the socket and token, and refresh resumed sessions.
Its spawn implementation depends on placement drivers, actas locks and installation state.

seatwire copies only `codex-queue-io.mjs` and `claude-code-queue-io.mjs`, unchanged, into `vendor/agmsg/`, and implements its own smaller state model in SQLite.
Teams and named agents replace agmsg's actas role files.

Adopting agmsg's channels would have brought its installer and per-installation state with them.
Because the copies are unchanged, an upstream update can be checked file by file.
When agmsg was checked again at `318b082b86508dbbc422fe709b46cac2fc99e25c` (commit 1a1eab1, 2026-11-02), the two modules were unchanged, so the copies were not updated.

Updating the adapters means recording the new commit in THIRD_PARTY.md, inspecting protocol and validation changes, and rerunning the socket, queue and live-agent tests.
