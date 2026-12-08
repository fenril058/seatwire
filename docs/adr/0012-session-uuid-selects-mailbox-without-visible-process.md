# A session UUID selects its mailbox even when its process is not visible

Status: accepted.
Decided in commit 85dc36a (2026-11-01); recorded on 2026-12-09.

Unless a name is given explicitly, commands such as `inbox`, `send` and `ack` find the caller's mailbox from the session UUID in the agent's environment or, without one, from a verified agent ancestor process.
Both paths also required the registered process to be alive as seen from the caller.
An agent's tool commands can run in a sandbox whose PID namespace hides the host process.
The regression for this case failed because the command required the host PID to be visible even for an exact registered UUID.

Mailbox identity and process availability are separate facts.
An authoritative session UUID selects the durable mailbox even if the process has exited or is hidden by a PID namespace.
Without a UUID or an explicit name, a command still requires a verified live ancestor.
Ambiguous and unknown UUIDs fail instead of selecting the latest session.

Mailbox access does not authorize notification: the host worker still checks the process witness and socket identity before every delivery.
Availability is reported separately.
New targets record their PID namespace, and peers and status report availability as unknown (online=null) when the caller cannot compare that namespace or the target is a shared Codex app-server.
Targets without a recorded PID namespace keep the earlier liveness display.
