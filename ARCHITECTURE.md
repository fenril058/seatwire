# seatwire architecture

This document states how seatwire behaves now.
When the behavior changes, the affected section is rewritten rather than extended.
The reasons for decisions that are hard to reverse are in the [architecture decision records](docs/adr/), and validation runs are in the [validation record](docs/VALIDATION.md).

## 1. Components and boundaries

seatwire is JavaScript ESM for Node.js 24 or later, using the built-in `node:sqlite` API and no npm dependencies ([ADR 0001](docs/adr/0001-javascript-and-node-sqlite.md)).
The Nix package runs Node.js 26 from the pinned nixpkgs and supplies tmux, used by spawn, and Git, used by project-team settings; seatwire uses no server framework.
A consumer whose seatwire input follows its own nixpkgs, such as a Home Manager configuration, runs the Node.js 26 release of that nixpkgs instead.
The node24 flake check runs the same tests on Node.js 24.

| Module | Responsibility |
| --- | --- |
| `store.mjs` | Messages, read receipts, mailboxes and their notification targets, session bindings, launch records, registration requests, notification leases and retry backoff |
| `identity.mjs` | Names, process witnesses, PID namespaces and process observation |
| `ownership.mjs` | Refusing an ownership change when the owner's process cannot be observed |
| `context.mjs` | Session UUIDs from hook input and the environment, automatic names and command identity |
| `projects.mjs` | Project-team settings and worktree root observation |
| `registration.mjs` | Managed SessionStart requests and their validation on the host |
| `spawn.mjs` | Managed tmux launches, despawn and launch status |
| `notify.mjs` | One notification attempt through the vendored agmsg I/O modules ([ADR 0002](docs/adr/0002-reuse-only-agmsg-io-modules.md)) |
| `worker.mjs` | Notification worker heartbeat records and their observation |
| `cli.mjs` | CLI commands, ordinary hook registration and the daemon loop |

Message storage and agent transports do not depend on terminal processes, and tmux is only the runtime for managed launches.
Nix owns the executable code, skills, hook configuration fragments and the user service; no installer modifies agent configuration.

## 2. State

State is kept in `$XDG_STATE_HOME/seatwire`, by default `~/.local/state/seatwire`, and `--state-home PATH` selects another base; either base must be an absolute path.
The process umask is 077.
The directory must be a private directory owned by the user, and the database and its WAL and shared-memory files must be private regular files owned by the user.
The threat model trusts other processes running as the same Unix user; team and agent names and launch IDs are not access control.
When creating a missing state directory fails, or SQLite refuses to open the database with a permission, read-only or cannot-open error, the error names the path and says how to grant access; seatwire never changes sandbox settings.

The database `messages.sqlite3` uses WAL, `synchronous=FULL`, a five-second busy timeout and `BEGIN IMMEDIATE` transactions.

| Table | One row is | Key |
| --- | --- | --- |
| `agents` | A mailbox and its notification state | team, name |
| `messages` | A message; `read_at` is its read receipt | id |
| `launches` | A managed launch record, as one JSON object | team, name |
| `pending_registrations` | A managed SessionStart request awaiting validation on the host, or one whose validation failed, with its error | launch ID |
| `session_bindings` | The mailbox a session UUID belongs to | session UUID |

The schema version is SQLite's user_version, now 2.
A new database is created at version 2 in one transaction, and version 1 is migrated by adding `pending_registrations`.
An unversioned database that contains a table, or any other version, is refused before the journal changes.
`session_bindings` belongs to version 2 and is created whenever it is missing, without changing user_version, under the schema policy in [ADR 0009](docs/adr/0009-expand-contract-schema-changes.md).
The nullable `request` column of `pending_registrations` is added the same way.
Data is never downgraded automatically.
A schema-1 binary refuses a version 2 database, so returning to one needs a backup from before the migration; a schema-2 binary without `session_bindings` opens the database and ignores the table, and one without the `request` column ignores it and keeps its value when it replaces a request.

Notification worker heartbeat records are separate files in `workers/` beside the database (section 8).

## 3. Mailboxes and session bindings

A mailbox is an `agents` row identified by team and name, with the kind `codex` or `claude-code`.
Team and agent names match `[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}`, and the team defaults to `default`.
Messages are addressed to a team and name, and a mailbox keeps its messages and receipts whatever happens to its notification target.

The notification target is a JSON object naming the session to notify.
Every target has the session UUID, the process ID, its witness (section 7), the observer's PID namespace when it could be read, and the project directory.
A Codex target adds the Codex home directory.
A Claude Code target adds the messaging socket, its identity, the token and the transcript path.
A managed target adds its launch ID.

| Mailbox state | `target` | Entered by | Notification |
| --- | --- | --- | --- |
| Offline | NULL | `register` without a session, or a spawn reservation for a new name | None |
| Targeted | JSON | Ordinary registration, or validation of a managed request on the host | While unread messages are newer than the notification cursor |
| Superseded | NULL; `error` names the successor | Another Claude Code session registering with the same process and socket (section 4) | None until a target is registered for the mailbox again |
| Revoked | NULL; `error` explains the revocation | A managed launch observing a second session UUID while the mailbox has no target or that launch's target (section 5) | None until a target is registered for the mailbox again |

Writing a target that differs from the stored one starts a new generation and resets the notification cursor, lease, retry state and error.
Writing an identical target changes nothing, so a repeated SessionStart keeps notification progress and an outstanding lease.
Clearing a target, by supersession or revocation, starts a new generation and resets the lease and retry state, but keeps the cursor, messages, receipts and session binding.
`register` without a session instead writes a NULL target like a changed target, even for a mailbox that is already offline: it starts a new generation, resets the cursor, lease, retry state and error, and can change the kind.
Changing an existing target is subject to the ownership rules in section 7.

`session_bindings` maps each session UUID to one kind, team and name ([ADR 0010](docs/adr/0010-session-bindings-apart-from-targets.md)).
One mailbox can hold several session UUIDs, for example after a role is taken over or a managed launch is started again without resume.
A registration that writes a target creates the binding in the same transaction; a pending managed request does not.
Bindings are never deleted, and only the adoption described below replaces one.
No binding is created without a target.
Registration refuses a session UUID that is bound to another mailbox or held by another mailbox's target.
These checks run inside seatwire's writer transactions; the database itself has no constraint that stops an older binary or direct SQL from creating a duplicate.
Existing duplicates are kept for reading rather than repaired, and no session or shared server is stopped to resolve them.

Opening the store adopts bindings from the targets it holds, including those that older schema-2 binaries wrote, and repeating the adoption changes nothing.
A session UUID held by exactly one target is bound to that mailbox, replacing a binding that names another mailbox.
A session UUID held by several targets gets no new binding, and an existing binding is ignored while another mailbox's target also holds its UUID, so the ambiguity error and explicit team selection remain.
A session UUID that appears in neither a target nor a binding, such as one whose target an older binary cleared, selects no mailbox.

## 4. Session identity

### Session UUIDs

A session UUID comes only from SessionStart input or the agent's environment, never from the newest transcript or the working directory.
Codex supplies `CODEX_THREAD_ID`; Claude Code supplies `CLAUDE_CODE_SESSION_ID`, and `CLAUDE_SESSION_ID` is accepted for compatibility.
A session UUID must match the UUID format with a version from 1 to 8 and the RFC variant.
Ordinary registration and automatic naming fail when hook input disagrees with the environment; a managed request from a pane with SEATWIRE_NAME, as every spawned pane has, takes the session UUID from the hook input without that comparison.
A session that registers for the first time without an explicit name gets the automatic name `KIND-UUID`.

### Ordinary registration

A SessionStart hook without a launch ID registers the session directly.
Its target uses the nearest ancestor process named `codex` or `claude`, found within twenty parents, and the canonical form of the input cwd, or of the hook's own cwd without one, as the project; a path that does not resolve is kept as given.
A Codex target takes its home from `CODEX_HOME`, by default `~/.codex`, which must be an absolute path.
A Claude Code target takes the socket from `CLAUDE_CODE_MESSAGING_SOCKET`, which must be a socket owned by the user, and the token from `CLAUDE_CODE_MESSAGING_TOKEN`.
Paths from hook input and the environment must be absolute and free of the control characters U+0000 to U+001F; the socket variable may carry a `uds:` prefix, and a nonempty token may contain only letters, digits, `.`, `_` and `-`.
`actas` builds the same target from the environment and registers it under `--name`, SEATWIRE_NAME or the automatic name, without the team selection and source rules below.

The team of a new registration comes from the worktree of the input cwd ([ADR 0013](docs/adr/0013-select-ordinary-session-team-by-worktree.md)).
Settings and the root are observed before the writer transaction, and the session UUID is matched and registered in one transaction:

1. An error observing the settings, the input cwd or the Git worktree root (see Project-team settings) refuses the registration, unless the session UUID's binding selects a mailbox (section 3) and the SessionStart source is startup, resume, clear, compact or fork ([ADR 0015](docs/adr/0015-unobservable-project-settings-refuse-only-new-sessions.md)).
   Such a session continues at step 3 and keeps its identity under step 4.
   Whether its worktree is configured is unknown, so the source is required as in a configured worktree.
2. In a configured worktree, the SessionStart source must be startup, resume, clear, compact or fork.
3. The session UUID is looked up in the bindings, then in the targets across all teams.
   Several matches, or a match of another agent kind, are refused.
4. A known session UUID keeps its team and name.
   An explicit team (`--team` or the hook's SEATWIRE_TEAM) or name that contradicts them is refused, and the settings are not applied.
   A resumed conversation whose role another conversation took over therefore returns to its mailbox under the ownership rules in section 7: a live or unobservable successor keeps the name and the resume is refused, and an exited one is replaced.
5. In a configured worktree, an unknown session UUID registers only for startup, clear or fork.
   Resume and compact are refused because the original identity cannot be restored, and so is a session whose automatic name already exists as a mailbox in any team, even when a name is given.
6. A new registration takes its team from `--team`, then the hook's SEATWIRE_TEAM, then the settings, then `default`.
   Without `--team`, a hook environment that disagrees with the settings is refused.
   The name is `--name` or SEATWIRE_NAME, otherwise the automatic name.

| Source | Configured worktree, unknown UUID | Configured worktree, known UUID |
| --- | --- | --- |
| startup | First registration | Keeps the existing identity |
| clear | First registration of the new UUID | Keeps the existing identity for a repeated event |
| fork | First registration of the new UUID | Keeps the existing identity for a repeated event |
| resume | Refused | Keeps the existing identity |
| compact | Refused | Keeps the existing identity |
| Missing or unknown | Refused | Refused |

In an unconfigured worktree, steps 2 and 5 do not apply, so SessionStart input without a source is accepted.
Without a source, a resume of a session UUID that has neither a binding nor a target cannot be told from a new session, so it may register under the default team.
The target's project comes from the cwd as described above, regardless of the worktree root, and `peers` compares it with the caller's own cwd (section 6).

### Project-team settings

The settings file is `$XDG_CONFIG_HOME/seatwire/projects.json`, by default `~/.config/seatwire/projects.json`, in the form `{"version":1,"projects":{"/absolute/worktree/root":"team"}}`.
It must be a regular file owned by the user, not writable by group or others, at most 64 KiB, and not a symlink.
The object has no other top-level keys, each key of `projects` must be an absolute path that resolves, each team must be a valid team name, and keys that resolve to the same canonical path are refused.
A missing file, or an empty `projects` object, means no worktree is configured, and Git is not run.
Any other invalid or unreadable settings stop the ordinary registration of new sessions in every directory, and the error names the settings file.
A relative `XDG_CONFIG_HOME` stops it in the same way, and `doctor` then reports `settings: null` with the state `invalid`.
A configured root that no longer resolves is invalid settings too, and the error also names the entry.
Bound sessions still return to their mailboxes under step 1 of ordinary registration ([ADR 0015](docs/adr/0015-unobservable-project-settings-refuse-only-new-sessions.md)).

The worktree root is `git rev-parse --show-toplevel` run in the canonical input cwd.
While any worktree is configured, hook input without a cwd, or with one that does not resolve, is an observation error under step 1 of ordinary registration.
Git runs without inherited `GIT_*` variables, without system and global configuration and without fsmonitor, with a two-second timeout and 64 KiB of output.
A directory that Git reports as outside any repository and that is not under a configured root is unconfigured.
Any other Git failure, or a worktree root outside the configured root that encloses the cwd, is such an error too.
A team is selected only by an exact match of the worktree root, so one worktree can be configured without its siblings and a nested repository does not inherit its parent's team.
seatwire never writes the settings file.

`doctor` reports the settings file, its state (`missing`, `ok`, `invalid` or `root-unavailable`) and whether each root resolves, without running Git.
`ok` does not promise that Git observation succeeds when the hook runs, and doctor reads the settings selected by its own `XDG_CONFIG_HOME`.
Managed launch registration does not read the settings.

### Claude Code supersession

Claude Code can keep one process, messaging socket and token across /clear while the session UUID changes ([ADR 0007](docs/adr/0007-claude-clear-supersedes-same-socket-targets.md)).
Registering a Claude Code target with a socket clears the target of every other Claude Code mailbox that has the same process witness, socket and socket identity and a different session UUID.
The earlier target is cleared only when that registration commits, after /clear has already switched the conversation, so an earlier mailbox's notification can still reach the new conversation (section 10).
Codex targets are never superseded.

### Command identity

`send`, `reply`, `inbox`, `history`, `ack` and `whoami` resolve the caller's mailbox in this order ([ADR 0012](docs/adr/0012-session-uuid-selects-mailbox-without-visible-process.md)):

1. `--name` selects that mailbox in `--team`, SEATWIRE_TEAM or `default`.
2. More than one distinct session UUID in the environment, or an invalid one, fails.
3. An inherited SEATWIRE_NAME selects that mailbox in `--team` or SEATWIRE_TEAM.
   Without either, it is in the team of the session UUID's binding when that binding names the same name, otherwise in `default`, so a name that SessionStart registered under a configured worktree's team resolves there.
   Without a session UUID, that mailbox is selected.
   With a session UUID, that mailbox's target must hold the same session, or, when the mailbox has no target, its binding must name that mailbox.
4. A session UUID selects its bound mailbox, if any, within the selected team, or in any team when no team is selected.
5. Otherwise a session UUID selects the target holding it, in the same scope.
   Without a session UUID, a target whose witness matches the nearest `codex` or `claude` ancestor of its kind is selected, only while its process is alive.
6. Anything other than exactly one candidate fails.

A session UUID selects its mailbox even when its process has exited or is hidden by a PID namespace.
Without `--team` or SEATWIRE_TEAM, `peers`, `spawn`, `despawn` and `retry` take their team from the same resolution: no candidate falls back to `default`, and an invalid or ambiguous identity fails the command.

## 5. Managed launches

`seatwire spawn KIND NAME` starts an agent in a dedicated tmux server, with `--boot-prompt TEXT`, `--resume UUID`, `--wait-ready` and `--ready-timeout MS` as options.
A nonempty `--resume` value must match the session UUID format and is passed to the agent; the launch records whichever session UUID its first request reports.

Spawn reserves the launch before starting tmux.
The reservation refuses a name that already has a launch record or whose existing target's owner is alive or cannot be observed (section 7).
It creates the mailbox if needed and commits a record in the `launching` phase, so that hooks can write while tmux starts.

The tmux server uses a private socket in `$XDG_RUNTIME_DIR/seatwire-tmux`, or beside the database without that variable, named from the launch ID.
Before reserving, spawn refuses a relative runtime base, a `seatwire-tmux` that is not a private directory owned by the user, a socket path over 100 bytes and a relative `CODEX_HOME`, for either kind.
The pane runs the agent with `exec`, so an exited agent leaves no shell behind.
The pane environment sets SEATWIRE_LAUNCH_ID, SEATWIRE_TEAM, SEATWIRE_NAME and XDG_STATE_HOME, and removes the spawner's session UUIDs, Claude Code messaging socket and token, and Claude Code nesting markers.
The managed SessionStart command is `node CLI --state-home STATE hook --kind KIND`, the same for every launch of a kind from one package and state directory ([ADR 0008](docs/adr/0008-fixed-managed-sessionstart-command.md)).
Codex runs with `--no-daemon` and receives the hook through `-c`; Claude Code receives it through `--settings`.
The server stores the launch ID in its global `@seatwire-launch` option.

| Phase | Entered when | Left when |
| --- | --- | --- |
| `launching` | The reservation commits | tmux starts and the server and agent are recorded, or a start failure removes the record or moves it to `failed`, with the exception below |
| `running` | The server and agent processes are recorded | Despawn removes the record |
| `failed` | Starting failed and the tmux server could not be confirmed gone | Despawn removes the record |

Spawn and despawn remove a launch record only if it is unchanged since they read it.
A start failure cleans up when the socket is not found, or when the server is confirmed and its session killed, and then removes the reservation; a record to which a SessionStart request has written `mailboxSession` is therefore not removed and stays in `launching`.
Without cleanup, the record moves to `failed` with the error and keeps its registration keys.

The launch record is one JSON object with two writers.

| Keys | Writer | Meaning |
| --- | --- | --- |
| `id`, `kind`, `phase`, `created`, `socket`, `home`, `project`, `starter` | spawn, at reservation | Launch ID, agent kind, phase, start time, tmux socket, Codex home, project directory and the spawning process |
| `pid`, `witness`, `pidNamespace`, `socketWitness`, `agent` | spawn, after tmux starts | The tmux server, its socket identity and the agent process |
| `error` | spawn | Why starting failed |
| `mailboxSession` | registration | The first session UUID the launch reported |
| `registrationRevoked` | registration | Set when the launch reported a second session UUID |

Store keeps the registration keys through spawn's updates and refuses any other key from registration.

### Registration of managed sessions

The host verifies and publishes managed targets ([ADR 0004](docs/adr/0004-host-publishes-managed-targets.md)).
A SessionStart hook with SEATWIRE_LAUNCH_ID, or with `--launch-id`, which takes precedence, submits a request instead of registering, without reading `/proc`; `actas` refuses `--launch-id`.
The request carries the session UUID and the input cwd, plus the Claude Code socket, token and transcript path, in at most 64 KiB.
The launch must match the launch ID and kind and be `launching` or `running`, and the cwd must match the launch's project.

The first session UUID is recorded in `mailboxSession`.
A request whose session UUID differs from `mailboxSession`, from this launch's target or from a pending request revokes the launch ([ADR 0006](docs/adr/0006-revoke-managed-launch-on-session-change.md)).
Revocation sets `registrationRevoked` and deletes the pending request, and commits before the hook reports the error.
When the mailbox has no target or this launch's target, revocation also clears that target and its retry state and starts a new generation.
A target that another registration wrote, such as an ordinary session that registered the name while the launch's request was pending, keeps its generation, lease and notification state, because revocation concerns only this launch.
A revoked launch accepts no request, whatever session UUID or source it reports.
A mailbox whose target revocation cleared is notified again only when a target is registered for it again.
For a managed session, the user stops the old launch with `despawn`, confirms that its agent has exited, and starts a new launch under the same team and name with `spawn --resume` of the original session UUID.
seatwire does not check that exit once the launch record and target are gone, and a forced despawn can remove the record while returning `forced stop requested; agent still exiting`.
The new launch registers whichever session UUID its first request reports, validated like any other.
`actas` and an ordinary SessionStart are ordinary registration and do not check the revocation.
A repeated SessionStart for a launch that already has its target changes nothing.

Each pass of the daemon and of `--wait-ready` takes up to 100 requests without an error, oldest first, across all launches; a request that waits still counts toward the 100.
A request waits while the launch is `launching` and its starter is alive.
Otherwise the launch must be `running` and not revoked, with its server and agent alive, its socket identity, `@seatwire-launch` value and server witness unchanged, and the same project.
The target combines the request with the agent's process, the validator's PID namespace and the launch ID; a Codex target takes the launch's home, and a Claude Code target records the socket identity.
Registration then checks again, inside its transaction, that the launch is not revoked and that the launch record and request payload are unchanged.
Each SessionStart gives the request a new random request ID, even when its payload is unchanged.
A failure is recorded on the request only while its payload and request ID are unchanged, so a request deleted, replaced with a different payload or submitted again meanwhile does not receive it.
This holds only while both the validator and the hook that submits the request again know the request ID.
A binary without the `request` column records a failure by launch ID and payload alone and keeps the earlier request ID when it submits a request again, so with such a binary on either side, a request submitted again with the same payload can still receive an earlier failure.
A success requires an unchanged launch record and payload but not the same request ID, so it also completes a request submitted again with the same payload meanwhile.
A request with an error is not validated again; a later SessionStart of the same launch and session UUID replaces it and clears the error.

A managed target counts as alive only while its launch record has the same launch ID, is `running` and not revoked, its server is alive, and the agent's PID and witness match the target.

`--wait-ready` waits from 1 to 300000 milliseconds, by default 30000, for a validated live target; readiness does not show that the model has run.
It fails when the request records an error, the launch is revoked or replaced, or the agent is no longer observed alive; the deadline is checked between passes, and a timeout reports the last registration detail.
A failed wait keeps the launch and its agent; they are inspected with `status` or stopped with `despawn`.
`status` reports each launch's phase, whether its server and agent are observed alive, whether the starter of a `launching` record is no longer observed alive (`abandoned`), its error, and its registration: `ready`, `pending`, `failed` or `revoked`.
The registration detail splits `pending` into `request-not-received`, `session-observed` and `awaiting-host-validation`, reports `failed` as `request-error`, and otherwise repeats the registration.

### Despawn

`despawn NAME` acts only on a launch record:

1. A record whose server, or starter without a server, and every recorded process have valid previous-boot witnesses is removed as `already stopped`, without touching any process or socket.
   A record that mixes previous-boot and other evidence is retained and refused.
2. A record without a PID namespace on any process is operated on only while it is `running`, the caller passes the procfs check in section 7, and its socket identity, launch ID and server PID and witness all match the live server.
   The tmux command itself runs only if the server still has that launch ID and PID.
   This path never fills in a missing PID namespace and is not evidence of exit or of name ownership.
3. Otherwise, a `launching` record whose starter is alive is refused.
   A recorded server that has exited removes the record as `already stopped`.
   Without a recorded server, a missing socket removes the record only when the starter has exited.
   An unobservable server, or an unobservable starter or socket where these checks need it, is refused and the record is retained.
   Before the interrupt or kill, despawn checks the server again: its socket identity and server PID and witness when recorded, and its launch ID.
   The interrupt or kill then runs on a separate tmux connection, without the in-server check of the path above.
4. Normal despawn sends an interrupt to the pane and keeps the record.
   `--force` kills the tmux session, removes the record if it is unchanged, and waits up to ten seconds for the agent to exit.

Disabling the Home Manager module removes the user service, which Home Manager stops on activation when it manages user services; it never despawns.
Hook trust is the agent's responsibility and is never granted or bypassed.

## 6. Notifications

A notification only asks the agent to read its inbox ([ADR 0003](docs/adr/0003-notifications-only-prompt-an-inbox-read.md)).
A message is committed before any notification about it, and only an explicit `ack` sets its receipt.

The daemon loop validates pending registration requests and makes at most one notification attempt per iteration, sleeping one second when it claimed no notification.
A claim, in one transaction, picks a targeted mailbox, in no defined order, without a live lease, past its retry time and with an unread message newer than its cursor, and leases it for thirty seconds with a random lease ID.
Leases serialize workers, and the claim of a crashed worker expires.
An attempt first requires the target to be alive.
Codex receives the text through `codex queue` for the target's thread and home, using SEATWIRE_CODEX or `codex`; the command must exit successfully within five seconds and print a queue confirmation for that thread.
Claude Code receives it through the messaging socket, which must still have the recorded identity, after an authentication line when a token is set; the attempt succeeds when the write to the socket completes within five seconds, and no reply is read.
The Claude Code message claims bypass mode when the latest permission mode in the last 1 MiB of the transcript is `bypassPermissions`; otherwise, including for an unreadable transcript or a tail without a mode, it claims no permission mode.

The text is `[seatwire:GENERATION:UPTO] New messages.`, followed by the `inbox` command line for that mailbox and state directory and the instruction to acknowledge only handled message IDs.
It states that reading or replying does not mark messages read, and it never contains a message body.

A completion is written only when the generation and lease are unchanged.
Success moves the cursor to the newest unread message ID of the claim and clears the failures, error and retry time.
Failure records the error, counts it and sets the retry time to `min(60 s, 1 s × 2^min(n, 6))` from now, where n is the number of consecutive failures before this one.
If writing a success fails, seatwire tries to complete the same claim as a failure with that error, so a successful transport can be counted as a failure.
A new target, a cleared target and `retry` start a new generation, so completions of earlier claims are ignored.
`retry NAME` requires a target, refuses while a lease is live, and resets the cursor, retry state and error without touching messages or receipts.

The daemon treats SQLITE_BUSY that outlasts the busy timeout as transient: it warns once per episode, retries on the next iteration and reports when the lock is released.
When both completion writes fail this way, the attempt stays unrecorded, so a successful notification may repeat.
Transport and validation failures are recorded as described above and do not end the loop.
Any other error that escapes an iteration ends the process, including SQLITE_LOCKED, a conflict within one connection that waiting does not resolve.
So do a lock timeout while opening the store at startup and, under `daemon --once`, SQLITE_BUSY.

### Notification states

`status` lists every mailbox with its unread count, notification cursor, failure count, retry time, lease expiry, error and availability.
Of the target it shows only the session UUID as `session`, or null without a target, so no transport credentials appear.
`status` and `doctor` report each mailbox's notification state, decided by the first matching row.

| State | Condition |
| --- | --- |
| `idle` | No unread messages |
| `no-target` | Unread messages and no target |
| `offline` | The caller's availability check gives `online: false` |
| `accepted-unacknowledged` | Every unread message is at or below the cursor |
| `in-flight` | A lease is live |
| `failed` | The last attempt failed |
| `pending` | Otherwise |

`acceptedUnread` counts unread messages at or below the cursor, and `pendingUnread` counts those above it; both are read in the same statement as the unread total.
`retry` resets the cursor, so accepted messages can move back to pending.
The state describes outstanding work, so an earlier transport error does not make messages already covered by the cursor appear failed, and a live lease takes priority over an earlier failure because a retry may be running.
A live lease means in-flight work or an unexpired abandoned claim, not proof of active I/O.
`pending` does not imply that the recipient is online, that a worker runs, that the hook is trusted or that the transport works.

`send` and `reply` report the recipient's state from the sender's view.

| `notification` | Condition |
| --- | --- |
| `none` | The recipient has no target |
| `recipient not running` | The sender's availability check gives `online: false` |
| `failing` | The last attempt failed |
| `pending` | Otherwise, with the recipient's `online` value |

These states are the sender's view when it sends and do not show that the recipient processed the message.
The worker claims eligible mailboxes regardless of them and checks liveness itself before each attempt.

### Availability

`online` is `true`, `false` or `null`:

- `false` when the mailbox has no target;
- `null` when the target records another PID namespace than the caller's, even with a previous-boot witness, or when the target records one and the caller cannot observe its process (section 7);
- `false` when the target is not alive, including a target with a malformed witness and a managed target whose launch fails the check in section 5, so `false` does not by itself show that the agent exited;
- `null` when the process is a shared Codex app-server or its command line cannot be read;
- `true` otherwise.

Availability is reported separately from the mailbox and from the liveness check that delivery uses.

`peers` lists a team's mailboxes by name with their project, kind, target session UUID (`session`, null without a target), error and availability, never transport credentials.
The session UUID is the one that `spawn --resume` takes; a mailbox's other bound session UUIDs are not listed.
Without `--all`, it keeps only mailboxes whose availability is not `false` and whose project and the caller's cwd have the same real path, or the same resolved path when one cannot be resolved, a comparison that runs neither Git nor a shell.

### Messages

A message body is 1 byte to 1 MiB, and both sender and recipient must exist in the team.
`reply` requires a message the caller received, sends to its sender, and does not acknowledge the original.
`ack` takes explicit IDs of messages the caller received and, before acknowledging any, refuses an empty list or an ID that is not a positive safe integer.
It ignores IDs of other mailboxes, unknown IDs, repeated IDs and messages already acknowledged, and reports how many messages it newly acknowledged.
`inbox` lists unread messages and `history` lists sent and received messages, in ascending ID order without a limit and without marking them read.

## 7. Process observation and name ownership

A process witness is `BOOT_ID:PID:START_TIME`, where the start time is field 22 of `/proc/PID/stat`.
Every liveness decision, except the comparison for records without a PID namespace described below and the availability of a target in another PID namespace (section 6), starts from one observation of a recorded process, evaluated in this order:

| Result | Reason | Condition |
| --- | --- | --- |
| unknown | `invalid-process-record` | The PID or the witness format is invalid |
| unknown | `boot-unavailable` | The current boot ID is malformed |
| absent | `boot-changed` | The witness's boot ID differs from the current one |
| unknown | `pid-namespace-unavailable` | The record has no PID namespace or another one than the observer's |
| unknown | `proc-namespace-unavailable` | The observer's procfs does not show its own PID namespace |
| unknown | `process-owner-unavailable` | The process belongs to another user |
| unknown | `invalid-process-stat` | The stat data has no numeric start time |
| absent | `process-exited` | The process is a zombie or dead, or its procfs entry is missing and signal 0 reports no such process |
| present | `process-verified` | The witness matches |
| absent | `witness-mismatch` | The witness differs |
| unknown | `process-unobservable` | Any other failure, including an unreadable boot ID |

The procfs check requires `/proc/self` to be the observer's PID and its NSpid to list only that PID.
The boot ID is compared before the PID namespace, so a previous-boot witness proves exit whatever namespace it records.

| Use | present | absent | unknown |
| --- | --- | --- | --- |
| Ownership changes | The owner keeps the name | The change proceeds under the other rules | Refused, except an identical target |
| Delivery, managed launch checks, command identity without a UUID | Alive | Not alive | Not alive |
| `online` | `true` or `null` (section 6) | `false`, but `null` for a target in another PID namespace | `null`, except `false` for an invalid record |
| Worker diagnostics | `online: true` | `online: false` | `online: null` |

A record without a PID namespace, such as one written before namespaces were recorded or by a process that could not read its own namespace, is alive for delivery, display and launch checks when its witness matches in the observer's namespace, so delivery to it continues until the session registers again.
Ownership changes never accept that comparison.

### Ownership changes

A registration that changes an existing target, a spawn reservation and despawn need positive evidence about the recorded owner ([ADR 0005](docs/adr/0005-release-names-only-on-confirmed-exit.md)).

| Existing target | Result |
| --- | --- |
| None | Registration and explicit offline registration proceed |
| Identical JSON for the same kind | Idempotent; generation, cursor and lease unchanged |
| Owner observed alive | A different session UUID, process, PID namespace, kind or an offline change is refused |
| Owner observed alive, same process and session UUID | Other target fields are updated as a changed target |
| Valid previous-boot witness | Exit is confirmed; registration and resume proceed under the other rules |
| Exit, or a witness mismatch, observed in the same PID namespace | Registration and resume proceed under the other rules |
| Owner unobservable | Refused; mailboxes, launches, requests and messages stay unchanged |

A refusal inside request validation is recorded as that request's error; the request is not deleted and the existing target is not cleared.
Neither the same session UUID, a resume source nor an explicit name bypasses an unobservable owner, and an identical target does not bypass the duplicate session UUID checks or the comparison of a managed request.
A target without a PID namespace, or with a malformed witness, cannot be released within the same boot; an identical target, mailbox reads by session UUID and operations on the mailbox itself still work.
Running the hook again does not refresh such a target, and a forced despawn does not refresh it or delete its target, unread messages or receipts.
A launch record that cannot be verified is not removed when its server is stopped from outside within the same boot, so a spawn of the same name stays refused.
No command force-releases such records.
seatwire has no review or approval operation, and such a record stays in place.
Retrying the operation from the normal host context may observe the owner; a record that still cannot be verified is left to an individual review outside seatwire, which needs its own approval.

Clear, fork, Claude Code supersession and managed revocation are separate rules and are not triggered by an observation failure.

State is assumed to belong to one Linux host whose boot ID comes from its own kernel.
Sharing the database across kernels or with virtualized boot IDs is unsupported, and WAL mode does not prevent it.

## 8. Worker diagnostics

Each daemon writes its own versioned JSON record to `workers/` beside the database when it starts and stops, and in its loop at most once per five seconds.
A record holds its ID, PID, witness, PID namespace, mode (`daemon` or `once`) and its start, update and stop times.

Readers inspect at most 128 directory entries and 4096 bytes per record, with no-follow, nonblocking opens of private regular files.
A record's process is observed as in section 7; an observation error is unknown, and a replaced witness is reported as `process-replaced`.
A record is `stopped` when it has a stop time or its process is observed absent, `unknown` when its times are in the future or out of order, `stale` after thirty seconds without an update, and `recent` otherwise, so a record whose process cannot be observed is judged by its times alone.
`stale` is not a confirmed exit, and `stopped` can also mean that the loop ended while the process has not exited yet.
The observation is incomplete (`complete: false`) when the directory cannot be read, has more than 128 entries, or holds a record that is unreadable, invalid or `unknown`; a missing directory gives a complete observation without records.
Single-run records keep their last activity but do not count as a continuous worker.
The aggregate state is `recent` when any daemon record is recent, even if the observation is incomplete; otherwise `unknown` when it is incomplete, then `stale`, `stopped` or `missing` by the daemon records found.

`status`, `doctor`, `send` and `reply` include this observation, and it never changes notification states.
No observation proves that a notification was accepted, the inbox was read or a message was acknowledged.
A missing record does not prove that no worker runs, because an older worker may write none.
Diagnostics never delete records, change messages or restart workers, and records are not garbage-collected.
A reporter that fails warns once and stops updating its record without stopping notification work, leaving its last record and at most one unfinished temporary file.
Older schema-2 binaries ignore these files.

## 9. Integration

Skills give both agents the CLI workflow, and SessionStart hooks register sessions.
The Home Manager module `programs.seatwire` is disabled by default.
Enabled with its other options at their defaults, it installs only the package, the skill for Claude Code (`~/.claude/skills/seatwire`) and for Codex (`~/.agents/skills/seatwire`), the hook fragment `$XDG_CONFIG_HOME/seatwire/hooks.json` and the user service `seatwire.service`; the fragment itself activates no hook.
The service runs `seatwire daemon` with `UMask=0077`, restarts on failure, and sets `XDG_STATE_HOME` and a PATH of the Home Manager profile's `bin`, `/usr/bin` and `/bin`.
`codexExecutable`, by default null, must be an absolute path and is passed as `SEATWIRE_CODEX`; without it the worker runs `codex` from that PATH.

| Option | Effect | Refused with |
| --- | --- | --- |
| `integrateClaude` | Adds the SessionStart hook to Home Manager's Claude Code settings | Mutable or disabled Claude Code settings; `claudePlugin` |
| `integrateCodex` | Adds the SessionStart hook to Home Manager's Codex settings | Mutable or disabled Codex settings; `codexHooksFile` |
| `claudePlugin` | For Claude Code settings not managed by Home Manager, installs the skill as a skills-directory plugin of regular files with its own SessionStart hook | `integrateClaude` |
| `codexHooksFile` | Owns the whole `~/.codex/hooks.json` with one SessionStart hook ([ADR 0014](docs/adr/0014-one-declarative-owner-for-codex-hooks.md)) | `integrateCodex`, Codex settings hooks, or a nonempty `programs.codex.hooks` while Codex is enabled |

Claude Code loads a skills-directory plugin in place without a trust prompt and rejects component symlinks that leave the plugin, which is why `claudePlugin` builds regular files.
`codexHooksFile` does not need `programs.codex` and writes no runtime config, hook trust, credentials or agent state, and Home Manager's collision check protects an existing unmanaged file; the user reviews and migrates such a file.
Removing `codexHooksFile` removes only its file and never deletes the mailbox database.
Codex merges hook sources from user, project, session and plugin layers, so other sources remain the user's responsibility, and `/hooks` is to be reviewed after activation.
A hook command contains the package's store path, so a package update may require a new review in the agent; Home Manager ownership does not make a hook trusted.

Agent sandboxes must be configured by the user to write the state directory.
The host notification worker performs socket and queue operations outside agent sandboxes.

## 10. Limits

- Process witnesses, PID namespaces, procfs and Unix ownership checks are Linux-specific; native Windows is not supported.
- The Claude Code socket and the Codex queue are version-dependent internal interfaces of the agents, reached through the pinned agmsg modules, and no range of compatible versions is claimed.
- Exactly-once notification is not claimed: an ambiguous transport failure, an unrecorded completion, or a paused worker whose lease expired can repeat a notification.
- A notification already claimed before a revocation or a Claude Code supersession can still be delivered; a revocation that clears the target and a supersession fence only later claims and completions.
- A Claude Code supersession takes effect when the new session's SessionStart registration commits, after /clear has switched the conversation inside the agent, so a notification for the earlier mailbox claimed before that commit and written to the socket after /clear can reach the new conversation; no check that seatwire makes before the write closes this window.
- A conversation switch inside a managed launch is noticed only when its SessionStart request passes the launch, kind, phase and project checks (section 5).
- A live shared Codex app-server does not show that a thread has an attached UI or can run a turn; the host still queues to the exact thread, its availability is `null`, and read receipts remain the evidence of processing.
- Ordinary registration needs a recognizable agent ancestor process; sessions are never attached, and transports never addressed, by guessing a process or a recent file.
- There is no fallback to typing into a terminal, no agent restart supervisor, no remote messaging and no role orchestration.
- A spawn socket file can remain after its tmux server exits (Issue #6), and worker records are not deleted.
- Runtime validation protects session metadata and message IDs; the code has no static type checking.
