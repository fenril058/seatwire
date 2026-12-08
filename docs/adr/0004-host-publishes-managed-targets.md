# The host verifies and publishes notification targets for managed launches

Status: accepted.
Decided in commit 2c39dc4 (2026-10-30); recorded on 2026-12-08.

A SessionStart hook may run inside the agent's sandbox or in another PID namespace.
In the first live validation, Codex's sandboxed `actas` command could not identify a host ancestor, and no notification target was registered for Codex.
The Codex profile would also have to be guessed from the sandbox's filtered environment.

For sessions started by `seatwire spawn`, the hook only submits a request and the host decides.
Spawn reserves a unique launch ID and commits it before starting tmux, and records the tmux server and the agent process with process witnesses (boot ID, PID and process start time).
The hook writes its authoritative session ID under that launch ID into a private request table.
The host notification worker checks the unchanged launch record, the launch ID stored as a tmux option on the server, the process witnesses and, for Claude Code, the socket ownership before it publishes a notification target.
The Codex profile is captured at launch.

The hook does not inspect host processes, and process lifetime comes from metadata the host recorded itself.
The launch ID fences the request and registration writes, so an old hook cannot claim a replacement launch.
It is a generation marker, not a secret or a boundary against code running as the same Unix user.
The database must still be writable from the hook's sandbox.
Sessions not started by spawn still register through the hook and need a recognizable agent ancestor.
The request table was added with schema version 2.
