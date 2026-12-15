# Unobservable project settings refuse only new sessions

Status: accepted.
Decided on 2026-12-12; recorded on 2026-12-14.
Supersedes [ADR 0011](0011-missing-project-root-refuses-registration.md).

Under ADR 0011 and ADR 0013, ordinary SessionStart registration was refused whenever `projects.json`, the hook's cwd or the Git worktree root could not be observed, including resumes of session UUIDs that already had a mailbox, and ADR 0011 left narrowing that refusal as a separate decision.
A stale entry for a deleted worktree therefore kept resumed conversations in every directory from registering again, so they were not notified.
Since session bindings (ADR 0010), a session UUID's mailbox no longer depends on its notification target, so the settings are not needed to find it.

When any of them cannot be observed, ordinary registration still refuses new session UUIDs with the same errors as before; an unusable settings file does so in every directory, and its error names the file and, for a missing root, the entry.
A session UUID whose binding selects a mailbox returns to that mailbox and team, as it would once the settings are fixed.
Whether the worktree is configured is then unknown, so the stricter rule of a configured worktree applies: the SessionStart source must be startup, resume, clear, compact or fork, and other input is refused even for a bound UUID.
A session UUID without a binding that selects a mailbox, including one held by several mailboxes' targets, is refused as before, and so is an explicit team or name that contradicts the binding.

Treating unobservable settings as absent remains rejected for the reason in ADR 0011: the sessions under a misspelled root would silently register under the default team.
Returning a bound UUID whatever its source was also rejected, because a configured worktree would refuse input without a recognized source.
