# Keep session bindings apart from notification targets and never delete them

Status: accepted.
Decided in PR #20 (commit 647c40d, 2026-12-08); recorded on 2026-12-08.

A session UUID identifies a conversation and a mailbox identifies a role.
The UUID was stored only inside the notification target, so clearing a target by Claude supersession or managed revocation also dropped the mailbox the conversation belonged to.
A resumed custom-named conversation then could not return to its mailbox, and a cleared UUID could be registered under another team or name.

The session_bindings table maps each session UUID to one kind, team and name, and one mailbox can hold several UUIDs.
A registration that writes a target creates the binding in the same transaction.
Clearing a target leaves the binding, and bindings are never deleted.
Registration refuses a UUID bound to another mailbox, and no command moves a binding.
Ordinary registration, and command identity without an inherited SEATWIRE_NAME, read the binding before the targets.

Opening the store adopts bindings from targets that older binaries wrote.
When a target and a binding disagree, the target wins: this binary never registers a bound UUID elsewhere, so only an older binary can have written that target, after the binding.
Letting the binding win would refuse such registrations and need a separate recovery command.
Adoption binds no UUID found in several targets, and a binding is ignored while another mailbox's target also holds its UUID, so the ambiguity error and explicit team selection remain.

Targets cleared before this table existed kept no UUID, so those associations cannot be recovered.
