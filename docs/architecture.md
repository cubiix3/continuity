# Architecture

Optional semantic adapters now feed the same broker through authorized passage
snapshots. See [ADR 005](adr/005-hybrid-retrieval.md) for fusion, model revision keys,
incremental cache writes, and post-await freshness checks. SDK `sync`, `search`, and
`context` calls are asynchronous; callers must await them. Byte budgets still cover
the complete compact JSON context bundle. Selection audit records remain local.

Continuity's unit of access is a `ProjectClient`, created by a trusted host from a
canonical directory registration. It exposes operations, not a namespace selector.
Agent adapters receive a narrower `AgentAdapter` contract with seven operations.

| Directory | Responsibility |
| --- | --- |
| `core` | Contracts, project resolver, namespace guard, context broker, memory policy, handoff service |
| `storage-sqlite` | Versioned schema, atomic persistence, revisions, FTS5 candidate search |
| `source-files` | Bounded filesystem scan, gitignore, exclusions, hashes |
| `sdk` | Trusted composition of Core and storage/source adapters |
| `cli` | Local user commands and service startup |
| `adapter-generic` | Small programmatic agent contract |
| `adapter-mcp` | Seven stdio MCP tools |
| `adapter-hooks` | Claude Code and Codex session hooks and explicit integration install/remove |
| `dashboard` | Local Dashboard UI |
| `retrieval-semantic` | Optional semantic retrieval adapters |
| `server` | Local HTTP v1 transport |

These directories share one distribution. Those with a `package.json` are private
pnpm workspace modules compiled by one TypeScript configuration; `dashboard`
holds UI assets copied into the distribution. They are not independently
published packages. Relative module imports keep one build and one set of
contracts. The Core never imports SQLite or provider SDKs.

## Identity and namespaces

`projects` stores a UUID, display name, identity version, and canonical root in the
private local database. The repository contains no identity file. `init` is
idempotent for a canonical path. Clones have separate identities; explicitly
registered Git worktrees share their primary project's identity and keep separate
source snapshots. Session and bootstrap resolution choose the nearest registered
project or attached workspace, stopping at an unregistered nested Git checkout.
Relocation is not automatically inferred from remote URLs or directory names.

Only `project:<id>` namespaces are enabled. Sessions and handoffs carry the owning
project ID; they do not grant an additional cross-project read capability. Global
and shared namespaces are deliberately absent. The local CLI can list registered
projects; the agent-facing HTTP endpoint lists only its bound project.

## Sync and retrieval

The source adapter scans allowed text/code files under hard limits: 64 KiB per
file, 2,000 indexed files, 8 MiB content, and 20,000 visited directory entries.
Large files are skipped; exceeding aggregate limits aborts sync without replacing
the last index. Nested `.gitignore` files apply conservatively. Parent exclusions
cannot be undone by a child ignore file.

Sync scans first, then updates resources and FTS5 atomically. An unchanged hash
keeps the resource ID and provenance. Changed versions become `superseded`, absent
or excluded versions become `missing`; old indexed content is cleared. `stale` is
reserved in the data model for an observed mismatch awaiting refresh. Current
synchronous refresh replaces it directly, so no stale candidate is returned.

Every search, context request, and memory proposal refreshes the project first.
On a bounded scan limit, context can return project memory without source evidence
and the workspace's open handoff. The bundle reports the unavailable sources.
File SHA-256 is the version reference, including uncommitted changes. The optional
[background runtime](background-runtime.md) also refreshes persisted snapshots
through bounded directory watches and periodic reconciliation. Removed or replaced
directories invalidate their previous snapshots through the same watch plan.
Git remains responsible for durable source history.

The broker ranks project rules before FTS5 matches, then relevant source-backed
memories. Ties use path and ID. Deduplication is by exact selected text. After the
rules, memories whose text matches at least half of the meaningful task terms may
use up to 25% of the budget before lower-ranked passages, in trust order; see the
[memory model](memory-model.md#context-and-trust). Sources split at headings,
declarations and bounded line ranges; returned passages keep their paths and line
numbers. Roles are validated and recorded; there are no role-specific ranking rules.

Budgets measure compact JSON in UTF-8 bytes, including provenance and metadata.
Items are admitted whole or skipped; requested budgets range from 512 to 32,000.
Search separately returns at most ten excerpts and at most 16,000 serialized
bytes. MCP adds transport framing outside the Core's bundle budget.

## Persistence

SQLite uses WAL, foreign keys, a busy timeout, and transactional numbered
migrations via `user_version`. Future schema versions are refused. Tables cover
projects, namespaces, resources, memories, memory revisions, handoffs, sessions,
observations, sync state, provenance, and historical context bundles. The
observation ingestion is available through the generic adapter and MCP, without
automatic memory promotion. Separate memory proposals follow Core evidence,
attribution and conflict policy; see the [memory model](memory-model.md).
Migrations add audited rebindings, retention timestamps, semantic caches, workspace
snapshots and handoff closures transactionally.

Memory policy decisions run inside a write transaction so concurrent local
processes cannot bypass conflict checks. Handoffs and their session/provenance
records are written atomically. The default database is
`~/.continuity/continuity.db`; `CONTINUITY_HOME` and `--home` support isolated stores.

`SemanticRetrievalPort` receives only authorized project passages. Optional Ollama
embeddings use SQLite caches scoped by project, workspace and model; replacing one
model's cache preserves the others. OpenViking uses scoped remote resource
references. Semantic failure preserves lexical retrieval. Configuration lives in
the private Continuity home and never enables a service or model download from
repository content. See [retrieval](retrieval.md).

An optional host-supplied `TokenEstimator` reports estimated tokens for the selected
items, with an optional `provider_model_hint`. There is no tokenizer dependency.
Estimates are advisory; their metadata is counted inside the unchanged hard byte
budget. Invalid estimates fail the request rather than weaken the byte limit.
See [operations](operations.md) for trusted review/rebind capabilities, which are
not passed to agents, and [the measured retrieval baseline](retrieval-baseline.md).
