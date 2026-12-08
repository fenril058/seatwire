# Notifications only prompt an inbox read; acknowledgement is the processing receipt

Status: accepted.
Decided in commit 84b4484 (2026-10-30); recorded on 2026-12-08.

seatwire reaches agents through the Codex queue and the Claude Code messaging socket.
Both are version-dependent internal interfaces of the agents, and their successful completion does not show that an agent read a message.
After an ambiguous transport failure, seatwire cannot tell whether the agent received the notification.

A message is committed to SQLite before any notification about it.
The notification carries only an instruction to read the inbox; it never carries the message body.
Notification progress is recorded separately from read receipts, and only an explicit `ack` marks a message read.
Exactly-once delivery of notifications is not claimed.

A repeated or failed notification therefore leaves the message itself unchanged in the mailbox.
Notification progress describes whether the host prompted the agent, not whether the agent processed the message.
Commit 85dc36a (2026-11-01) added to the instruction that only handled message IDs are to be acknowledged.
