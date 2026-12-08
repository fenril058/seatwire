# A session UUID change permanently revokes a managed launch's registration

Status: accepted.
Decided in PR #7 (commit e127f91, 2026-11-07); recorded on 2026-12-08.

A managed launch keeps its team and name while the conversation inside it can change.
Its notification target follows the session UUID that the SessionStart hook reports.
SessionStart input carries no evidence that distinguishes a delayed event from a legitimate resume within the same process.

The first valid UUID is bound in the launch record, even while host verification is pending.
A different valid UUID permanently revokes automatic notification registration for that launch, for both Claude Code and Codex.
One transaction clears the target, lease and pending request and changes the generation, and the revocation survives reopening the database.
Neither replaying the original UUID nor declaring source=resume restores it.
Recovery is explicit: stop the old launch, confirm its exit, and start a new managed launch that resumes the original UUID and passes the usual process, tmux, socket and mailbox checks.

An earlier design restored the launch when the original UUID returned.
It was rejected because the UUID alone cannot tell a delayed event from a resume; regression tests reproduced restoration by a replayed old event, including one that claimed source=resume.

Revocation fences later claims and stale database completions, not external I/O.
A notification claimed before revocation can still be delivered.
Unread messages and acknowledgement history stay in the mailbox, and a new UUID does not inherit it automatically.
