# Select an ordinary session's team from its worktree root

Status: accepted.
Decided in PR #15 (commit 8f973d2, 2026-11-18); recorded on 2026-12-09.

A session started without `seatwire spawn` registered under the default team unless a team was given explicitly.
A shared Codex app-server may not receive the environment of the terminal that started the client, so a SEATWIRE_TEAM set there may not reach the hook.

A single user-level SessionStart hook stays, and no project hook is added.
A user-owned settings file, `$XDG_CONFIG_HOME/seatwire/projects.json`, maps absolute Git worktree roots to teams.
The hook resolves the worktree root of the cwd in its SessionStart input with `git rev-parse --show-toplevel` and selects a team only on an exact root match.
One worktree can therefore be configured without its sibling worktrees, and a nested root does not inherit its parent project's team.
A new registration takes its team from `--team`, then the hook environment's SEATWIRE_TEAM, then the settings, then default, and is refused when the environment and the settings disagree without `--team`.
A session UUID already held by a notification target keeps that target's team and name even when the settings change.
A UUID whose target had been cleared could not be matched this way until session bindings (ADR 0010).
Only configured worktrees require a recognized SessionStart source and refuse resume and compact events for an unknown UUID, whose original identity cannot be restored.
Unconfigured worktrees keep accepting the earlier hook input, including input without a source.
In both kinds of worktree, registration is refused for a session UUID held by several targets or by another agent kind, and when an explicit team or name contradicts the existing registration.
The notification target's project and peers filtering still use the input cwd.

The root is not inferred from the app-server's process cwd or environment.
In the Codex 0.169.0 source, the SessionStart cwd is built from the turn context's cwd.

Git becomes a runtime dependency when settings are used, and a failed Git observation is not read as the default team.
The settings file is data the user reviews separately; changing it is not assumed to trigger Codex's hook definition review.
Invalid settings are not treated as absent settings (ADR 0011).
