# Keep the managed SessionStart command identical across launches

Status: accepted.
Decided in commit 9593746 (2026-11-02); recorded on 2026-12-08.

Codex stores hook trust in config.toml as a hash of the hook definition.
Spawn embedded the launch ID, team and name in each managed SessionStart command, so every managed Codex launch stopped at "Hooks need review".

The managed SessionStart command is the same for every launch of the same agent kind, and the launch ID, team and name reach the hook only through the tmux pane environment.
Managed Codex runs with `--no-daemon`, so the hook inherits that environment and the registered process is the session's own process rather than a shared app-server.
Because tmux copies the spawner's environment into the pane, the pane drops the spawner's session UUIDs, Claude messaging socket and token, and Claude nesting markers.

The command still names the seatwire build and the state directory, so a package update or another state directory needs a new review of the hook.
seatwire neither grants nor bypasses hook trust.
