# JavaScript on Node.js with node:sqlite and no npm dependencies

Status: accepted.
Decided in commit 84b4484 (2026-10-30); recorded on 2026-12-08.

seatwire needed one runtime for durable messaging, agent notification and process checks.
The agmsg notification I/O modules it reuses are JavaScript ESM.

seatwire is written in JavaScript ESM for Node.js 24 or later and stores its state through the built-in `node:sqlite` API.
It has no npm dependencies and no runtime installer; the pinned Nix Node.js runtime supplies SQLite.

The options compared were:

| Option | Trade-off |
| --- | --- |
| JavaScript | Reuses the agmsg I/O directly, with one runtime and its native test runner; lowest initial complexity |
| Rust or Go core with JavaScript I/O | Typed core, but two languages and two build and runtime interfaces; Go also needs a SQLite binding |
| Rust or Go only | One executable, but the agent protocol and cancellation logic must be ported and kept in step with upstream |
| Shell | Easy hooks, but external SQLite and process tools make transactions and structured state fragile |

The codebase does not claim static type checking; runtime validation protects session metadata and received message IDs.
