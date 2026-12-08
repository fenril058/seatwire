# Claude /clear supersedes targets that share the process and socket

Status: accepted.
Decided in commit 246ce6f (2026-11-02); recorded on 2026-12-08.

On Claude Code 2.1.316, /clear keeps the process, its messaging socket inode and token, and starts a new session UUID.
Both registrations then appeared online, and a notification for the earlier session landed in the new conversation, which has no claim to that mailbox.

Registering a Claude Code session with a socket removes the notification target of every other Claude Code registration with the same process witness, socket and socket witness.
Their messages and receipts stay, status records which session took over, and resuming the earlier session registers it again.

Codex targets are not superseded this way, because a queue item names its thread and one shared app-server serves several threads.
