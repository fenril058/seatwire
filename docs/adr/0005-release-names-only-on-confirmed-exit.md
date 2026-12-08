# Release a name only on confirmed exit of its owner

Status: accepted.
Decided in PR #16 (commit 94d0ff4, 2026-11-26); recorded on 2026-12-08.

Changing an existing notification target relied on a liveness check that returned false when the process could not be observed.
An isolated reproduction at commit 8f973d2 denied the observer access to a live owner's `/proc` entry.
The CLI then took the owner offline, a hook overwrote the name, the managed start guard let a new launch through, and despawn deleted the launch record.

Changing an existing target, starting a managed launch and despawn require positive evidence about the recorded process.
A process confirmed alive keeps its name.
A confirmed exit, or a witness mismatch observed in the same PID namespace, releases it.
When the process cannot be observed, the change is refused and the existing rows stay, except for an exact replay of the same target.
This covers denied access, an unknown or different PID namespace within the same boot, a malformed record and an unreadable boot ID.
A missing `/proc` entry alone is not exit; signal 0 must also report ESRCH in the same PID namespace.
A valid witness whose boot ID differs from the current one proves exit before the PID namespace is compared, so a resume after a reboot is allowed.

This assumes state on a single Linux host whose boot ID comes from its own kernel.
Sharing the database across kernels or with virtualized boot IDs is unsupported, and WAL mode does not prevent it.
No CLI operation releases a record whose owner cannot be verified; such a record needs individual review.
Clear, fork, Claude supersession and managed revocation remain separate, explicit paths, and are not generalized to releasing a name when observation fails.
