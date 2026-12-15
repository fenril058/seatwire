# A configured project root that no longer resolves refuses ordinary registration

Status: superseded by [ADR 0015](0015-unobservable-project-settings-refuse-only-new-sessions.md).
Decided in PR #15 (commit 8f973d2, 2026-11-18) and kept, with its reason recorded, in PR #17 (commit 875ea01, 2026-12-06); recorded on 2026-12-08.

`projects.json` maps Git worktree roots to teams for ordinary SessionStart registration.
Invalid or unreadable settings are not treated as absent settings.
Deleting a worktree leaves its root in the settings until someone removes the entry.

A configured root that no longer resolves makes the settings invalid.
Ordinary registration is then refused in every directory, including resumes of known UUIDs, until the entry is fixed or removed.
The error names the settings file and the entry, and `doctor` reports whether each root resolves.
Managed launch registration does not read the settings and is unaffected.

Treating a missing root as unmapped would keep registration running everywhere.
It was rejected because a misspelled root would then silently register the sessions under it to the default team.
Narrowing the refusal, for example by matching existing UUIDs before observing the settings, was left as a separate decision.
