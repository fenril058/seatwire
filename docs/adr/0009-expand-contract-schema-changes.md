# Raise user_version only for changes older binaries cannot accept

Status: accepted.
Decided in PR #20 (commit 647c40d, 2026-12-08); recorded on 2026-12-08.

The store records its schema version in SQLite's user_version, and a binary refuses an unknown version before changing the journal.
A rollback runs an older binary against the current database, and data is never downgraded automatically.
Adding the session bindings table raised the question of whether every schema change must raise user_version, which would make every rollback a restore from backup.

Schema changes follow expand/contract: the old and new forms coexist until every writer uses the new one, and only then is the old form removed.
While expanding, user_version stays the same and only new tables and nullable columns are added, which binaries of the same version ignore.
The new binary fills the new structure idempotently from what older binaries wrote, including writes made during a rollback.
Only a change older binaries cannot accept, such as a NOT NULL column or a changed column meaning, raises user_version, and its rollback restores a backup.

A rollback to a binary of the same schema version then needs no restore.
A new column in the messages table would appear in the inbox output of those binaries, because they select every column.
