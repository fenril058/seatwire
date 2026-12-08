# Raise user_version only for changes older binaries cannot accept

Status: accepted.
Decided in PR #20 (commit 647c40d, 2026-12-08); recorded on 2026-12-08.

The store records its schema version in SQLite's user_version, and a binary refuses an unknown version before changing the journal.
A rollback runs an older binary against the current database, and data is never downgraded automatically.
Raising user_version therefore makes a rollback across that change restore a backup.

Schema changes follow expand/contract, in which a new form is added alongside the old one (expand) before the old one is removed (contract).
This decision sets the rules for the expand step.
An expansion keeps user_version and makes only additions that older binaries of that version can ignore, such as new tables and nullable columns.
The new binary fills the new structure idempotently from what older binaries wrote, including writes made during a rollback.
Only a change older binaries cannot accept, such as a NOT NULL column or a changed column meaning, raises user_version, and its rollback restores a backup.

A rollback to a binary that can ignore the expansion then needs no restore.
A new column in the messages table would still appear in the inbox output of those binaries, because they select every column.
