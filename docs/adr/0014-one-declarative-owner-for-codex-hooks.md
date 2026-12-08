# One declarative owner for Codex's hooks.json

Status: accepted.
Decided in PR #9 (commit 21db170, 2026-11-07); recorded on 2026-12-09.

Codex merges hook sources across user, project, session and plugin layers, and Home Manager's programs.codex can also declare hooks.
With the Home Manager revision pinned then (`095fef2f265c3c0da4fe315efba8f8a04495ab34`), five conflicting forms of Codex hook settings evaluated successfully alongside seatwire's hook file and could shadow the seatwire definition.
The seatwire SessionStart hook could then be missing without any error.

The opt-in programs.seatwire.codexHooksFile option owns the whole ~/.codex/hooks.json as a Home Manager file with a single SessionStart handler.
Evaluation fails when integrateCodex, Home Manager inline hooks, or a nonempty programs.codex.hooks with programs.codex enabled is selected with it, in attribute-set, literal path and string store-path forms.
Sources are not merged automatically, including under Codex's XDG layout.
The option does not write runtime config, hook trust, credentials or agent state.
An unmanaged existing file is protected by Home Manager's collision check and is not replaced by force; the user reviews it and resolves the collision.

Automatic merging was rejected so that the file keeps one owner.
The module can reject only the declarative settings it can see; project, plugin and other runtime sources remain the user's responsibility, so /hooks is reviewed after activation.
The hook definition contains the package's store path, so a package update may require a new review in Codex.
