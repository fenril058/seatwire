# seatwire architecture

## Decision: JavaScript on Node.js 24 or later

Use JavaScript ESM and the built-in `node:sqlite` API.
No npm dependencies or runtime installers are required.
The pinned Nix Node runtime supplies SQLite; the package includes tmux for optional process management.

| Option | Reuse / API changes | Packaging / testing | Maintenance cost |
| --- | --- | --- | --- |
| JavaScript | Direct reuse of agmsg notification I/O | One runtime, native test runner | Lowest initial complexity; runtime pinned |
| Rust + JavaScript | Direct I/O reuse | Two build/runtime interfaces | Typed core, but IPC and two languages |
| Go + JavaScript | Direct I/O reuse | SQLite binding plus Node | Same two-language burden |
| Rust or Go only | Port protocol and cancellation logic | Single core executable | More initial work and upstream drift |
| Shell | Easy hooks | External SQLite and process tools | Transactions and structured state become fragile |

## Boundaries

`store.mjs` owns messages, read receipts, registrations and notification leases.
`identity.mjs` validates Linux process start times and boot identity.
`notify.mjs` owns retry policy and calls vendored I/O adapters.
`cli.mjs` exposes explicit CLI operations and lifecycle hook registration.
`spawn.mjs` owns launch reservations and tmux identity checks.
`registration.mjs` accepts managed hook requests and verifies them on the host.
`worker.mjs` records optional per-process heartbeats and reads bounded diagnostic observations.
Nix owns executable code, skills, hooks configuration fragments and the user service.
No installer modifies agent configuration.

Persistent state resides in `$XDG_STATE_HOME/seatwire`, defaulting to `~/.local/state/seatwire`.
SQLite uses WAL, busy timeout and immediate transactions.
Schema version 2 is created transactionally; version 1 is migrated additively, and unknown versions fail before journal changes.
Rollbacks never downgrade data automatically.
Additions that schema-2 binaries can ignore, such as new tables and nullable columns, keep user_version at 2, so rolling back to such a binary needs no restore.
A new messages column would appear in the inbox output of those binaries, because they select every column.
A change they cannot accept, such as a NOT NULL column or a changed column meaning, raises user_version, and its rollback restores a backup.
Directories are private, and database/token files are private to the current Unix user.
The threat model trusts other processes running as the same Unix user.

## Session and notification identity

Session IDs come only from lifecycle input or explicit agent environment, never newest-file inference.
A registration includes a process start witness and Linux boot ID.
A live different owner cannot replace a registration.
Claude sockets additionally require ownership and an unchanged inode.
Codex uses an exact thread UUID and absolute profile path.
No bridge or rollout guessing is implemented.

The durable message commit precedes notification.
Notifications contain only an inbox instruction.
Notification progress is distinct from explicit read receipts.
Transactional leases serialize workers and expire after crashes; session generations fence stale updates.
Transport completion is not proof that an agent read a message.
An ambiguous transport failure may repeat a nudge; exactly-once external delivery is not claimed.
The daemon loop treats SQLITE_BUSY that outlasts the busy timeout as transient: it warns once per episode and retries on the next cycle instead of exiting.
A completion write that fails this way can leave a successful notification unrecorded, so the nudge may repeat.
SQLITE_LOCKED reports a conflict within one connection, which waiting does not resolve, so it ends the process like other errors.
A lock timeout while the daemon opens the store at startup, or in `daemon --once`, also ends the process.

## Upstream findings

agmsg commit `7082fc03f3a6e3f8d5375bb07bec6b39a674a79b` separates queue I/O from its channel state machines.
Its channel state machines depend on install.db, role-session files, bridge state and operation generations.
Its SessionStart scripts capture profile/thread or socket/token and refresh resumed sessions.
Its spawn implementation also depends on placement drivers, actas locks and installation state.
seatwire reuses only the two self-contained I/O modules and implements its own smaller state model.
Teams and named agents replace actas role files.
Names may be explicitly selected or derived from an authoritative SessionStart UUID.

cclens commit `14c611720a98a4fbec2b576fe878175031ef651d` uses crane, rust-overlay and bundled rusqlite.
Its core, adapters and SQLite store are separated, with inline Rust unit tests.
The initial commit defaults the CLI to a relative `cclens.db`; its plugin instructions explicitly select XDG cache.
It uses schema creation/additive column handling, not a versioned persistent-message migration contract.
seatwire adopts separation of responsibilities, but deliberately uses durable state and strict schema versioning.

## Integration scope

Skills provide the CLI workflow for both agents.
Hooks register session metadata; Home Manager manages only dedicated skill paths and a separate hook fragment by default.
Agent settings integration is opt-in through existing Home Manager options after validating the pinned module definitions.
Sandbox access to the state directory must be explicitly configured by the user.
The host notification service performs socket/queue operations outside agent sandboxes.

Internal notifications are version-dependent: local probes found Codex CLI 0.165.0 with `queue` and Claude Code 2.1.312.
Upstream reports Claude socket support from 2.1.302; no universal version compatibility is claimed.
Official Codex plugin documentation also requires trust review for unmanaged hooks: https://developers.openai.com/plugins/build/plugins.

A later local checkout update to cclens `39cadc2d22522c09a99010659155393361780695` was also inspected.
That version uses XDG state, private permissions, transactional additive schema reconciliation and rejection of newer user_version values.
The earlier cache observation applies to the initial plugin instructions; the CLI itself used a relative path.

## Managed processes

Each explicit spawn creates a dedicated tmux server at a random private socket path.
Its boot/process witness and socket inode are stored in SQLite.
Despawn verifies both before acting; normal mode requests an interrupt and reports that exit remains unconfirmed.
Force mode kills only that managed session.
Disabling Home Manager stops the notification worker but never invokes despawn.
SessionStart hook trust remains the agent's responsibility and is never bypassed.

## Revision: host-side managed registration

Spawn reserves a unique launch ID and commits before invoking tmux.
The host records both the dedicated tmux server and the pane's agent process with boot/start witnesses.
The pane command uses exec so an exited agent does not leave an idle shell falsely alive.
The SessionStart hook submits its authoritative session ID under that exact launch ID into a private SQLite request table.
It does not need to inspect host ancestors.
The host notification worker verifies the unchanged launch record, server marker, process witnesses and Claude socket ownership before publishing a notification target.
The Codex profile is captured at launch rather than guessed from the sandbox's filtered environment.
No newest-transcript inference, automatic hook trust or sandbox bypass is introduced.

Schema 2 adds the request table transactionally and preserves version 1 messages and launch records.
Version 1 binaries reject schema 2 on rollback.
The request and registration writes are fenced by launch ID; an old hook cannot claim a replacement launch.
Within one live launch, changing to a different session UUID is rejected until a new managed launch is created.
An optional wait-ready waits for host-verified registration, not proof of model consumption.

The non-managed hook and actas path still require a recognizable ancestor; arbitrary pre-existing sandboxed sessions are not attached by guessing a process.
The managed path relies on the agent's trusted SessionStart input for the session UUID and on host-owned launch metadata for process lifetime.
The launch ID is a generation marker, not a secret or a boundary against malicious code running as the same Unix user.
The database must still be writable from the hook's filesystem sandbox.
Registration errors remain visible in status; no automatic hook trust is performed.
The runtime uses Node.js, tmux for spawn, and Git when project-team settings are used.
The Nix package supplies these executables; no helper server framework is introduced.

## Ordinary-session discovery

`context.mjs` resolves authoritative session metadata and delegates process identity to `identity.mjs`.
SessionStart without an assigned role registers KIND-UUID, choosing the default team unless explicit or configured worktree routing applies.
Existing session UUIDs are resolved across teams before registration under the same database writer transaction.
Their existing team and name are preserved; explicit conflicts and legacy duplicate targets fail.
New registrations cannot assign one UUID to different teams or names, even after its target was cleared.
Commands resolve the durable mailbox using an authoritative environment UUID, falling back to a verified live ancestor only when no UUID was supplied.
An exact UUID does not require the host process to be visible from the caller namespace.
Ambiguous and unknown UUIDs fail instead of selecting the latest session.
Peers expose project, kind, name and liveness, never transport credentials.
Project matching uses canonical directories, without Git or shell dependencies.
Optional project-team routing is separate: it uses Git to identify the worktree root from Hook input cwd, without changing target.project or peers filtering.
Only configured worktrees require recognized SessionStart sources and reject unresolvable resume or compact events.
Unconfigured worktrees retain legacy source-free registration; a UUID whose target was cleared before session bindings existed still cannot be recovered there.
A configured root that no longer resolves is invalid configuration: ordinary registration is refused in every directory, and the error names the settings file and the entry.
doctor reports the settings state and whether each configured root resolves, without running Git.
See [Project team selection](docs/PROJECT_TEAMS.md) for the compatibility boundary.
Explicit offline identities continue to work.
Reply validates the original recipient and commits a new message without acknowledging the original.

Linux process witnesses and Unix ownership checks remain platform-specific.
The discovery layer adds no new /proc, tmux or shell dependency; native Windows still needs process, ACL and notification adapters and is not supported yet.
Runtime validation protects session metadata and received-message IDs; this revision does not claim static type checking across the existing JavaScript codebase.

The default runtime is Node.js 26 LTS from the pinned nixpkgs input.
The additional node24 flake check runs the same suite on Node.js 24, which package.json still accepts.
A consumer whose seatwire input follows its own nixpkgs, such as a Home Manager configuration, runs the Node.js 26 release of that nixpkgs instead of this pin.

## Collaboration responsibilities

| Responsibility | Current implementation | Boundary |
| --- | --- | --- |
| Messaging Core | Store message, reply, receipt and lease operations | Persists mail independently of terminal processes |
| Agent Adapter | SessionStart metadata in cli/registration, vendored queue/socket I/O | Translates agent-specific identity and delivery contracts |
| Session Runtime | identity, spawn, host registration reconciliation | Verifies process lifetime; tmux is only the optional managed runtime |
| Operator Interface | status, peers, doctor, retry, spawn/despawn | Reports unread counts, retry timing and failures without exposing credentials |

These are responsibilities within the existing modules, not four new service processes.
A future runtime may replace tmux without replacing message storage or agent transports.
The current adapter registration code still lives partly in cli.mjs; extracting it is preferable to introducing a generic plugin framework when another adapter is actually needed.

Mailbox identity and process availability are separate facts.
The authoritative session UUID selects a durable mailbox even if the process has exited or is hidden by a PID namespace.
This does not authorize a notification to a dead process: the host worker still checks the full process witness and socket identity before every delivery.
New targets record their Linux PID namespace; peers/status return online=null when the caller cannot compare that namespace, cannot observe the process, or the target is a shared Codex app-server, and peers retain these candidates with unknown availability.
A target with a malformed witness stays offline, because it can never identify a live process.
Old targets lacking namespace metadata retain the previous online-display behavior; an observation error may still appear as offline on that legacy display path.
This display compatibility does not establish ownership or authorize target changes.
Within the same boot, re-running a hook does not automatically refresh a namespace-less target: only an exact target replay remains idempotent, and ownership changes remain blocked without the required evidence.
Ownership checks compare a valid witness's boot ID first: a different boot proves exit even when the recorded PID namespace is missing or different.
This assumes state on a single Linux host and its genuine kernel boot ID; database sharing across kernels or virtualized boot IDs is unsupported and is not prevented merely by WAL mode.
Within the same boot, the ownership observer still rejects unobservable or namespace-less targets, while exact target replays and mailbox reads remain available.
Despawn can forget a previous-boot launch without touching a process or socket only when its server (or starter) and every recorded process have valid previous-boot witnesses; mixed or malformed evidence is retained.
See [ownership protection](docs/OWNERSHIP.md) for the compatibility boundary.
Delivery, online display and launch checks use the same process observation; delivery and launch checks count only a verified process as alive.
They therefore never compare a PID recorded in another namespace, and a process awaiting reaping is not alive.
Only a record without a PID namespace keeps comparing its witness in the observer's namespace, so delivery to such a target does not stop before the session registers again.

An identical SessionStart target preserves notification progress and outstanding leases.
A changed target on resume starts a new generation, preserving messages while fencing old completion writes.
The retry operation resets notification progress only, refuses a currently leased delivery, and leaves messages and receipts unchanged.
It can repeat a notification whose external acceptance was ambiguous; exactly-once delivery is still not guaranteed.

The inspected agmsg revision remains 7082fc03f3a6e3f8d5375bb07bec6b39a674a79b.
Its Codex SessionStart adapter explicitly separates hook identity from sandboxed tool-shell identity and avoids assigning one shared daemon PID to an arbitrary seat when several candidates exist.
seatwire similarly avoids guessing a process or newest transcript, while retaining its own SQLite data and declarative Nix integration.

A live shared Codex app-server does not prove an individual thread has an attached UI or can immediately run a model turn.
The host may still queue to that exact thread UUID, but availability is reported as unknown and read receipts remain the evidence of processing.
Runtime process verification is intentionally separate from per-session availability; a future supported agent API can refine the latter without changing message semantics.

## Revision: daily use and managed sessions

Codex stores hook trust in config.toml as a definition hash under a key naming the hook source, event and indices; the entry observed for a `-c` override was `/<session-flags>/config.toml:session_start:0:0`.
Spawn therefore keeps the managed SessionStart command identical across launches and passes the launch ID, team and name only through the pane environment.
The command still names the seatwire build and the state base, so an update or another state directory needs a new review.
Managed Codex runs with `--no-daemon`, so the hook inherits that environment and the registered process is the session's own process rather than a shared app-server.
The pane environment drops the spawner's session UUIDs, Claude messaging socket and token, and Claude nesting markers, because tmux copies the spawner's environment.
No hook trust is granted or bypassed by seatwire.

Forced despawn waits a bounded time for the recorded agent process to exit.
The rule that a live process keeps its name is unchanged; the wait only makes the reported state match it.

A Claude Code process keeps one messaging socket, inode and token across /clear while the session UUID changes.
A notification addressed to the earlier session would reach the new conversation, which has no claim to that mailbox.
Registering a Claude session therefore removes the notification target of other registrations with the same process witness and socket.
Their messages and receipts remain, status records which session took over, and a later resume registers the earlier session again.

Managed launches bind their first observed UUID, including a pending registration before a target is published.
A different UUID permanently revokes automatic registration for that launch in its existing JSON record.
Revocation commits before the hook reports an error, clears the target, lease, retry state and pending request, and changes the generation, as supersession does.
Old SessionStart events and claimed resume events cannot restore that launch, because their provenance cannot be distinguished.
Recovery requires explicitly stopping the old launch and resuming the original UUID in a new managed launch through host process, launch and socket validation.
Launch publication preserves registration metadata written concurrently by startup hooks.
Store names the launch-record keys that registration writes; registration cannot write other keys, and spawn's updates keep those.
Reconciliation compares the launch record and pending payload and checks revocation again inside the registration transaction.
A previously claimed notification can still execute or finish external I/O after revocation, but its DB completion is fenced.
See [session switching](docs/SESSION_SWITCH.md) for verification limits.

Codex targets are not superseded this way because a queue item names its thread and a shared app-server serves several threads.

`send` and `reply` report the recipient's notification state from the sender's view: pending, none, recipient not running or failing.
These states describe whether the host will try to prompt the recipient, not whether it processed the message.

Agent status includes an additive notification object with state, acceptedUnread and pendingUnread.
Both counts are read in the same SQLite statement as the notification cursor and total unread count.
Accepted unread messages have IDs at or below the successful transport cursor; they are not processing receipts.
Liveness remains a separate true/false/null value.
An active lease indicates in-flight work or an unexpired abandoned claim, not proof of active I/O.
No automatic repeat notifications or acknowledgement changes are introduced.

Worker observations are additive to status, doctor, send and reply and never change notification states.
Each daemon writes its own private, versioned JSON record beside the database; SQLite remains schema 2.
Loop updates are throttled to five seconds, and thirty seconds without an update means stale activity, not confirmed process exit.
PID observations require matching PID namespaces and a procfs view matching the observer's numeric PID.
The observer's NSpid must contain only its own PID, excluding ancestor procfs views without requiring access to PID 1.
Observation errors remain unknown; process start witnesses, boot identity and zombies distinguish replaced or exited processes.
A previous-boot witness reports an exited worker whatever namespace it records, and a missing procfs entry reports exit only when signal 0 also finds no such process.
A stopped record can also mean the worker loop ended while the process has not exited yet.
Single-run records retain their last activity but are excluded from continuous worker availability.
Multiple records are evaluated separately before aggregation; an older worker may emit no record at all.
No observation proves transport acceptance, inbox retrieval or acknowledgement.

Readers inspect at most 128 directory entries and 4096 bytes per record, using no-follow nonblocking opens and private regular-file checks.
Limit excess, invalid records and read errors make the observation incomplete; positive recent observations can still be reported with complete=false.
Diagnostics never delete records, mutate message state, or restart workers.
A failed reporter warns once and disables its own updates without stopping notification work.
Its last record and at most one unfinished temporary file remain; no automatic garbage collection is performed.
Old schema-2 binaries ignore these files, and missing records cannot establish that no worker is running.

Opening the store reports the directory or database when writes are denied, instead of the generic SQLite or recursive mkdir error, and does not change sandbox settings.

`programs.seatwire.claudePlugin` installs the skill as a Claude Code skills-directory plugin whose SessionStart hook runs the same package.
This serves users whose Claude settings are not managed by Home Manager without editing `settings.json`.
Claude loads user skills-directory plugins in place without a trust prompt and rejects component symlinks that leave the plugin, so the module builds a directory of regular files.
The opt-in codexHooksFile option owns only ~/.codex/hooks.json and leaves runtime config, hook trust and credentials to Codex.
It rejects inline Home Manager hook integration and nonempty programs.codex.hooks when Codex is enabled, including file and directory sources.
Normal activation collision checks still protect pre-existing unmanaged files.
Other project and plugin hook sources remain the user's responsibility; the module cannot prove global uniqueness.
A package path change updates the definition and may require review through Codex /hooks.
Removing the option removes only its managed file; it never grants trust or deletes the mailbox database.

The agmsg revision checked during this revision was `318b082b86508dbbc422fe709b46cac2fc99e25c`.
The two vendored I/O modules are unchanged since `7082fc03f3a6e3f8d5375bb07bec6b39a674a79b`, so the vendored copies were not updated.
agmsg's per-turn Stop/PostToolUse inbox hooks provide a delivery path that does not depend on its daemon; seatwire does not adopt them in this revision.

## Revision: session bindings

A session UUID identifies a conversation and a mailbox identifies a role, so their association is stored apart from the notification target.
The session_bindings table maps each session UUID to one kind, team and name, and one mailbox can hold several UUIDs, for example after a role is taken over or a managed launch is started again without resume.
A registration that writes a target creates the binding in the same transaction; a pending managed request does not.
Clearing a target by Claude supersession or managed revocation leaves the binding, and bindings are never deleted.
Registration refuses a UUID bound to another mailbox, so a released UUID cannot move to another name; no command moves one.

Ordinary registration, and command identity without an inherited SEATWIRE_NAME, read the binding before the targets.
A resume after supersession therefore returns to its custom name, and the environment UUID selects its mailbox even when that mailbox has no target.
An inherited SEATWIRE_NAME is accepted through the binding only while that mailbox has no target; otherwise the target must hold the same session.
Resuming a conversation whose role another conversation took over returns to that mailbox.
A successor that is live, or whose exit cannot be confirmed, keeps the name and the resume is refused; an exited successor is replaced.

The table is an expand step under the schema policy above, so older schema-2 binaries ignore it.
Opening the store adopts bindings from the targets that such binaries wrote, and repeating the adoption changes nothing.
A UUID held by exactly one target is bound to that mailbox.
If its binding names another mailbox, the target wins: this binary never registers a bound UUID elsewhere, so only an older binary can have written that target, after the binding.
A UUID found in several targets stays unbound, keeping the ambiguity error and the explicit team selection.
Targets cleared before this revision kept no UUID, so those associations remain unrecoverable.
Binding only, without a target, for sessions whose notification target cannot be created is not introduced.
