# wicked-bus Specification v1.0.0

A lightweight, local-first event bridge for the wicked-\* ecosystem. SQLite-backed, single-host,
poll-based delivery. No network transport in v1.

**Package**: `wicked-bus`  
**Node.js**: >= 18.0.0 (ESM primary)  
**Storage**: SQLite via `better-sqlite3`  
**Spec date**: 2026-04-11

---

## Table of Contents

1. [Overview](#1-overview)
2. [Quick Start](#2-quick-start)
3. [Package Layout](#3-package-layout)
4. [DomainStore Schema (Full DDL)](#4-domainstore-schema-full-ddl)
5. [Event Schema](#5-event-schema)
6. [Registration Contracts](#6-registration-contracts)
7. [Delivery Semantics](#7-delivery-semantics)
8. [CLI Reference](#8-cli-reference)
9. [Integration Patterns](#9-integration-patterns)
10. [Failure Modes and Error Codes](#10-failure-modes-and-error-codes)
11. [Configuration Reference](#11-configuration-reference)
12. [Cross-Platform Support](#12-cross-platform-support)
13. [Versioning and Migration](#13-versioning-and-migration)
14. [Known v1 Constraints](#14-known-v1-constraints)

---

## 1. Overview

`wicked-bus` is a local event bridge that lets wicked-\* plugins publish and subscribe to domain
events without any network transport. Events are stored in an SQLite database (`bus.db`) using WAL
mode, and delivered to subscribers via an explicit cursor-poll model.

**Design principles**:
- **Local-first**: all data lives in `~/.something-wicked/wicked-bus/bus.db`; no sockets, no HTTP
- **At-least-once delivery**: cursors persist across restarts; unacked events are re-delivered
- **Graceful degradation**: callers that cannot reach the bus log a debug message and continue
- **Fire-and-forget integration**: all integration hooks are non-blocking; the bus never slows the caller
- **Single-host only** (v1): multi-machine fan-out is deferred to v2

**Supported wicked-\* integrations**:
| Plugin | Integration Type | Timeout |
|--------|-----------------|---------|
| wicked-ledger (QE evidence) | `wicked-bus` CLI via `spawnSync`, fire-and-forget | 2 s |
| wicked-garden | Python subprocess via `wicked-bus` CLI, fire-and-forget | 5 s |
| wicked-crew | Node.js dynamic import; durable subscriber + emitter | non-blocking |

<!-- historical -->
The v1 table listed wicked-testing (Node.js dynamic import + `Promise.race`,
50 ms) and wicked-brain (Python subprocess, 100 ms); both products retired in
2026-08 — their integrations live on in wicked-ledger / wicked-garden's `qe`
domain and wicked-estate respectively.
<!-- /historical -->

---

## 2. Quick Start

### Installation

```bash
npm install wicked-bus
```

`better-sqlite3` compiles a native addon; it must be installed in the same environment as wicked-bus.

### Initialize the data directory

```bash
wicked-bus init
# → {"initialized": true, "data_dir": "/Users/alice/.something-wicked/wicked-bus", "db_path": "...bus.db"}
```

### Emit your first event

```bash
wicked-bus emit \
  --type wicked.test.run.completed \
  --source qe \
  --payload '{"runId":"run-abc","status":"passed","duration_ms":840}'
# → {"event_id": 1, "idempotency_key": "550e8400-..."}
```

### Register a subscriber and poll

```bash
# Register
wicked-bus register \
  --role subscriber \
  --plugin my-consumer \
  --filter 'wicked.test.run.*' \
  --cursor-init latest
# → {"subscription_id": "...", "cursor_id": "...", "last_event_id": 1}

# Poll (NDJSON stream, Ctrl-C to exit)
wicked-bus subscribe \
  --plugin my-consumer \
  --filter 'wicked.test.run.*'
```

### Check status

```bash
wicked-bus status
```

---

## 3. Package Layout

### npm Package Identity

```json
{
  "name": "wicked-bus",
  "version": "1.0.0",
  "description": "Lightweight local-first event bridge for the wicked-* ecosystem",
  "type": "module",
  "engines": { "node": ">=18.0.0" },
  "license": "MIT"
}
```

### Exports Map

```json
{
  "main": "./lib/index.js",
  "exports": {
    ".": {
      "import": "./lib/index.js",
      "require": "./lib/index.cjs"
    },
    "./cli": "./commands/cli.js"
  },
  "bin": {
    "wicked-bus": "./commands/cli.js"
  }
}
```

The CJS wrapper (`lib/index.cjs`) is a thin re-export shim for tooling that cannot consume ESM.
It must not be the primary API surface.

### Dependencies

```json
{
  "peerDependencies": {
    "better-sqlite3": ">=9.0.0"
  },
  "peerDependenciesMeta": {
    "better-sqlite3": { "optional": false }
  },
  "dependencies": {
    "uuid": "^9.0.0"
  },
  "devDependencies": {
    "vitest": "^1.0.0"
  }
}
```

`better-sqlite3` is a required peer (not bundled) because it compiles a native addon at install
time. The plugin cannot pre-bundle it without locking to a specific Node.js ABI.

### Directory Structure

```
wicked-bus/
├── package.json
├── .claude-plugin/
│   └── plugin.json              # Claude Code plugin registration
├── lib/
│   ├── index.js                 # Public API: emit, subscribe, register, poll, ack
│   ├── index.cjs                # CJS shim
│   ├── db.js                    # SQLite connection manager + schema bootstrap
│   ├── schema.sql               # DDL for all tables (full source of truth)
│   ├── emit.js                  # Event emit logic + validation
│   ├── poll.js                  # Subscriber poll logic + cursor advancement
│   ├── sweep.js                 # TTL / deduplication sweep worker
│   ├── paths.js                 # Cross-platform data directory resolution
│   ├── config.js                # config.json read/write helpers
│   ├── errors.js                # Typed error classes (WB-001 through WB-006)
│   └── validate.js              # Event schema validation
├── commands/
│   ├── cli.js                   # Main CLI entry (shebang: #!/usr/bin/env node)
│   ├── cmd-init.js
│   ├── cmd-emit.js
│   ├── cmd-subscribe.js
│   ├── cmd-status.js
│   ├── cmd-replay.js
│   ├── cmd-cleanup.js
│   ├── cmd-register.js
│   ├── cmd-deregister.js
│   ├── cmd-list.js
│   └── cmd-ack.js
└── scripts/
    └── postinstall.js           # Auto-init: creates data dir on npm install
```

### CLI Binary

The `commands/cli.js` shebang must be `#!/usr/bin/env node` and the file must have execute
permission. npm's bin wrapper handles Windows resolution via `node` automatically.

---

## 4. DomainStore Schema (Full DDL)

**File**: `lib/schema.sql`

All `CREATE TABLE` statements use `IF NOT EXISTS` — the schema is idempotent and safe to re-apply.

### Initialization Sequence

`lib/db.js` runs these PRAGMAs in order before executing `schema.sql`:

1. `PRAGMA journal_mode = WAL;`
2. `PRAGMA synchronous = NORMAL;`
3. `PRAGMA foreign_keys = ON;`
4. `PRAGMA busy_timeout = 5000;`

| PRAGMA | Value | Reason |
|--------|-------|--------|
| `journal_mode` | `WAL` | Concurrent readers do not block writers; required for multi-process access |
| `synchronous` | `NORMAL` | fsync on WAL checkpoint only; safe against OS crash; balances durability with throughput |
| `foreign_keys` | `ON` | Enforce cursor → subscription referential integrity at DB level |
| `busy_timeout` | `5000` | Retry DB locks for up to 5 seconds before surfacing `SQLITE_BUSY` |

### Full DDL

```sql
-- ============================================================
-- wicked-bus v1 schema
-- ============================================================

PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

-- ── events ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS events (
    event_id          INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type        TEXT    NOT NULL CHECK(length(event_type) <= 128),
    source_plugin     TEXT    NOT NULL CHECK(length(source_plugin) <= 64),
    payload           TEXT    NOT NULL,                 -- JSON text
    schema_version    TEXT    NOT NULL DEFAULT '1.0.0',
    idempotency_key   TEXT    NOT NULL UNIQUE,          -- UUID; DB-enforced uniqueness
    emitted_at        INTEGER NOT NULL,                 -- Unix epoch ms
    expires_at        INTEGER NOT NULL,                 -- emitted_at + ttl_ms  (visibility filter)
    dedup_expires_at  INTEGER NOT NULL,                 -- emitted_at + dedup_ttl_ms (row deletion trigger)
    metadata          TEXT                              -- JSON text, nullable
);

CREATE INDEX IF NOT EXISTS idx_events_event_type       ON events(event_type);
CREATE INDEX IF NOT EXISTS idx_events_emitted_at       ON events(emitted_at);
CREATE INDEX IF NOT EXISTS idx_events_expires_at       ON events(expires_at);
CREATE INDEX IF NOT EXISTS idx_events_dedup_expires_at ON events(dedup_expires_at);
-- idempotency_key already covered by its UNIQUE constraint index

-- ── subscriptions ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS subscriptions (
    subscription_id          TEXT    PRIMARY KEY,           -- UUID
    plugin                   TEXT    NOT NULL,
    role                     TEXT    NOT NULL
                               CHECK(role IN ('provider','subscriber')),
    event_type_filter        TEXT    NOT NULL,              -- exact or wildcard pattern
    schema_version           TEXT,                          -- declared by provider; NULL for subscribers
    registered_at            INTEGER NOT NULL,              -- Unix epoch ms
    deregistered_at          INTEGER,                       -- NULL = active
    health_check_interval_ms INTEGER DEFAULT 60000
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_plugin ON subscriptions(plugin);
-- Partial index: active subscriptions only (SQLite supports WHERE clause in indexes)
CREATE INDEX IF NOT EXISTS idx_subscriptions_active
    ON subscriptions(plugin, role)
    WHERE deregistered_at IS NULL;

-- ── cursors ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cursors (
    cursor_id         TEXT    PRIMARY KEY,                 -- UUID
    subscription_id   TEXT    NOT NULL
                        REFERENCES subscriptions(subscription_id)
                        ON DELETE RESTRICT,
    last_event_id     INTEGER NOT NULL DEFAULT 0,          -- 0 = before first event
    acked_at          INTEGER,                             -- Unix epoch ms; NULL until first ack
    created_at        INTEGER NOT NULL,                    -- Unix epoch ms
    deregistered_at   INTEGER                              -- NULL = active; set by wicked-bus deregister
);

CREATE INDEX IF NOT EXISTS idx_cursors_subscription_id ON cursors(subscription_id);
CREATE INDEX IF NOT EXISTS idx_cursors_active
    ON cursors(subscription_id)
    WHERE deregistered_at IS NULL;

-- ── schema_migrations ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS schema_migrations (
    version     INTEGER PRIMARY KEY,
    applied_at  INTEGER NOT NULL,                          -- Unix epoch ms
    description TEXT
);

-- Seed version 1 if not already present
INSERT OR IGNORE INTO schema_migrations(version, applied_at, description)
VALUES (1, unixepoch() * 1000, 'initial schema');
```

### Column Summary by Table

**`events`** (AC-19)

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `event_id` | INTEGER | PK AUTOINCREMENT | Assigned by DB; never supplied by producer |
| `event_type` | TEXT | NOT NULL, max 128 chars | Dot-separated namespace |
| `source_plugin` | TEXT | NOT NULL, max 64 chars | e.g. `"wicked-crew"` |
| `payload` | TEXT | NOT NULL | JSON text; max `max_payload_bytes` (default 1 MB) |
| `schema_version` | TEXT | NOT NULL DEFAULT `'1.0.0'` | Semver; declared by producer |
| `idempotency_key` | TEXT | NOT NULL UNIQUE | UUID v4; auto-generated if not supplied |
| `emitted_at` | INTEGER | NOT NULL | Unix epoch ms; set by wicked-bus on write |
| `expires_at` | INTEGER | NOT NULL | `emitted_at + ttl_ms`; visibility filter for polls |
| `dedup_expires_at` | INTEGER | NOT NULL | `emitted_at + dedup_ttl_ms`; row deletion trigger |
| `metadata` | TEXT | nullable | JSON text; arbitrary producer-supplied context |

**`subscriptions`** (AC-20)

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `subscription_id` | TEXT | PK | UUID |
| `plugin` | TEXT | NOT NULL | Plugin name |
| `role` | TEXT | NOT NULL CHECK | `'provider'` or `'subscriber'` |
| `event_type_filter` | TEXT | NOT NULL | Exact match or wildcard pattern |
| `schema_version` | TEXT | nullable | Declared by provider; NULL for subscribers |
| `registered_at` | INTEGER | NOT NULL | Unix epoch ms |
| `deregistered_at` | INTEGER | nullable | NULL = active; set on soft-delete |
| `health_check_interval_ms` | INTEGER | DEFAULT 60000 | Reserved for v2 health-check polling |

**`cursors`** (AC-21)

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `cursor_id` | TEXT | PK | UUID |
| `subscription_id` | TEXT | NOT NULL FK | References `subscriptions(subscription_id)` ON DELETE RESTRICT |
| `last_event_id` | INTEGER | NOT NULL DEFAULT 0 | 0 = before first event |
| `acked_at` | INTEGER | nullable | Unix epoch ms; NULL until first ack |
| `created_at` | INTEGER | NOT NULL | Unix epoch ms |
| `deregistered_at` | INTEGER | nullable | NULL = active; soft-delete marker |

**IMPORTANT — `cursors.deregistered_at`**: this column is REQUIRED (AC-31). `wicked-bus deregister`
soft-deletes cursor rows by setting `deregistered_at` to the current timestamp, NOT by hard-deleting
them. Events already in the log remain intact.

---

## 5. Event Schema

### Envelope Fields

| Field | Type | Required | Constraints | Notes |
|-------|------|----------|-------------|-------|
| `event_id` | integer | Auto | AUTOINCREMENT PK | Never supplied by producer |
| `event_type` | string | Yes | max 128 chars; pattern: `wicked.<domain>.<noun>.<verb>` | See naming convention |
| `source_plugin` | string | Yes | max 64 chars | e.g. `"wicked-crew"` |
| `payload` | object | Yes | Valid JSON; max `max_payload_bytes` (1 MB) | Serialized as TEXT in DB |
| `schema_version` | string | No | semver; default `"1.0.0"` | Declared by producer |
| `idempotency_key` | string | No | UUID v4; auto-generated if omitted | UNIQUE DB constraint |
| `emitted_at` | integer | Auto | Unix epoch ms | Set by wicked-bus on write |
| `expires_at` | integer | Auto | `emitted_at + ttl_ms` | Visibility filter for polls |
| `dedup_expires_at` | integer | Auto | `emitted_at + dedup_ttl_ms` | Row deletion trigger |
| `metadata` | object | No | Nullable JSON | Arbitrary producer-supplied context |

### Naming Convention

```
wicked.<domain>.<noun>.<past-tense-verb>
```

- All lowercase, dot-separated
- `<domain>`: the producing product's short name (e.g. `qe`, `crew`, `garden`, `interactive`), or a
  designed namespace a producer owns and has catalogued (e.g. wicked-core's `team`, `gate` and
  `estate`, stamped `domain=wicked-core`). These are examples. The generated catalog below is
  authoritative for the wicked-owned domains and designed namespaces: a producer that does not
  own one never emits under it. A new external producer mints its own short domain by this
  grammar (e.g. `wicked.myplugin.task.completed` with `domain=my-plugin`; see the README).
  `test` survives only as a legacy-stable QE-lifecycle namespace, emitted under the `qe`
  domain column.
- `<noun>`: entity that changed (`gate`, `phase`, `project`)
- `<past-tense-verb>`: what happened (`completed`, `started`, `passed`)

All catalog event types use **four segments**. Three-segment names (e.g. `wicked.qe.passed`)
are not used and should not be constructed dynamically.

### Validation Rules (WB-001 triggers)

- `event_type`: required; string; max 128 chars; must match `/^wicked\.[a-z0-9_]+(\.[a-z0-9_]+)*$/`
- `source_plugin`: required; string; max 64 chars
- `payload`: required; must be a valid JSON-serializable object
- `schema_version`: if present, must match semver `/^\d+\.\d+\.\d+$/`
- Payload size: `JSON.stringify(payload).length <= config.max_payload_bytes`

### Event Catalog

> **Currency note (2026-08-30):** the tables below are **generated** from the
> producers' machine-readable seams (event registries, event-type constants,
> emit call sites) by `gen_event_catalog.py` in wicked-core
> (`crates/wicked-governance/seed/`, AW-21). Do not hand-edit rows — edit the
> producing seam (or the annotations file next to the script) and regenerate;
> `--check` is the staleness gate, `--drift` the declared-vs-emitted query
> (report also embedded in `wicked-core/EVENTS.md`). The original v1 catalog
> predated the wicked-testing and wicked-brain retirements (2026-08). <!-- historical -->

Events are grouped by the grammar's `<domain>` segment. The `wicked.test.*`
lifecycle types are a **legacy-stable namespace** kept by decision at the
wicked-testing retirement — the types kept their names; the `domain` column <!-- historical -->
stamp is `qe`.

<!-- BEGIN GENERATED EVENT-CATALOG TABLES (AW-21) — generated by wicked-core crates/wicked-governance/seed/gen_event_catalog.py; do not hand-edit between the markers, edit the producing seam or event-catalog-annotations.json and regenerate -->

#### `crew` events — engine (wicked-core), crew product lifecycle, and garden's shared phase lifecycle

| Event type | Declared / emitted at | Trigger / description | Key payload fields |
|---|---|---|---|
| `wicked.crew.agent_plan.created` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.agent_session.completed` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.agent_session.started` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.agent_task.completed` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.agent_work.distributed` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.cli.ranked` | `core:crates/wicked-apps-core/src/lib.rs` (const) | — | — |
| `wicked.crew.conformance.recorded` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.council.deliberated` | `core:crates/wicked-apps-core/src/lib.rs` (const) | — | — |
| `wicked.crew.council.requested` | `core:crates/wicked-apps-core/src/lib.rs` (const) | — | — |
| `wicked.crew.council.voted` | `core:crates/wicked-apps-core/src/lib.rs` (const) | — | — |
| `wicked.crew.council_seat.failed` | `core:crates/wicked-apps-core/src/lib.rs` (const) | — | — |
| `wicked.crew.governance.conformance_recorded` | `core:crates/wicked-governance/src/engine.rs` (const) | ConformanceClaim recorded by the governance engine (`wicked-governance src/engine.rs`) | claim ids + `obligation_count` (no rule text) |
| `wicked.crew.membership.attached` | `crew:packages/crew/src/projects/events.ts` (const) | Run attached to a crew project; `domain` stamp `wicked-crew` | project id, run id |
| `wicked.crew.membership.detached` | `crew:packages/crew/src/projects/events.ts` (const) | Run detached from a crew project; `domain` stamp `wicked-crew` | project id, run id |
| `wicked.crew.phase.approved` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.phase.ready-for-gate` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.phase.rejected` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.phase.started` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.phase.transitioned` | `core:crates/wicked-orchestration/src/gate.rs` (const)<br>`garden:scripts/_bus.py` (registry) | Phase approved and advanced to next | — |
| `wicked.crew.policy.evaluated` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.policy.registered` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.policy.violated` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.project.archived` | `crew:packages/crew/src/projects/events.ts` (const) | Crew project archived; `domain` stamp `wicked-crew` | project id |
| `wicked.crew.project.created` | `crew:packages/crew/src/projects/events.ts` (const) | Crew project created; `domain` stamp `wicked-crew` | project id + descriptor |
| `wicked.crew.project.updated` | `crew:packages/crew/src/projects/events.ts` (const) | Crew project updated; `domain` stamp `wicked-crew` | project id + changed fields |
| `wicked.crew.run.launched` | `core:src/bus.rs` (const)<br>`garden:scripts/_bus.py` (registry) | Launch confirmed by the engine (bus-as-truth handoff); `domain` stamp `wicked-core`; idempotency-keyed on the run id | `run_id`, `workflow`, `problem` |
| `wicked.crew.run.requested` | `core:src/bus.rs` (const — **no emit seam**)<br>`garden:scripts/_bus.py` (registry) | Governed run intent (human CLI / scheduler / campaign); `domain` stamp = the requester's own — the engine's launch poller matches by event type, not domain | `workflow?`, `problem`, `args?` (payload contract in `wicked-core src/bus.rs`) |
| `wicked.crew.task.completed` | `core:src/cli_runner.rs` (const)<br>`garden:scripts/_bus.py` (registry) | Workflow unit completion (verdict in payload); `domain` stamp `wicked-core` | run/unit ids + verdict |
| `wicked.crew.task.dispatched` | `core:src/cli_runner.rs` (const)<br>`garden:scripts/_bus.py` (registry) | Workflow unit handoff to a governed worker; `domain` stamp `wicked-core` | run/unit ids + dispatch descriptor |
| `wicked.crew.watch_finding.cleared` | `crew:packages/crew/src/watch/events.ts` (const) | crew's watch registry: the condition resolved, the operator dismissed it, or a roll-up replaced it | `watch_id`, `entry_id`, `entry_version`, `project_id?`, `reason` (`resolved` / `dismissed` + `dismissed_by` / `rolled_up` + `replaced_by`); key: the raised row's `watch_id` + `cleared`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.crew.watch_finding.raised` | `crew:packages/crew/src/watch/events.ts` (const) | crew's watch registry (Watchtower): a check produced a finding, a flag or a proposal (DES-trigger-registry §4.5) | `watch_id`, `entry_id`, `entry_version`, `check`, `kind`, `severity`, `watch_kind`, `attach`, `project_id?`, `sentence`, `facts`, `anchor`, `evidence[]`, `model`, `rolled_up`; key: `run_id` or `-`, `entry_id`, `entry_version`, `subject`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re`; `domain` stamp `wicked-crew`, subdomain `watch` |
| `wicked.crew.workflow.completed` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |
| `wicked.crew.workflow.started` | `core:crates/wicked-apps-core/src/lib.rs` (const — **no emit seam**) | — | — |

#### `estate` events — governance-corpus lifecycle (wicked-core `wicked-governance`, AW-22)

| Event type | Declared / emitted at | Trigger / description | Key payload fields |
|---|---|---|---|
| `wicked.estate.doc.drifted` | `core:crates/wicked-governance/src/events.rs` (const) | Drift tooling (`wicked-core rules drift`) — once per drifted governed doc | `doc_path`, `doc_id`, `reason`, `rule_ids`, `rule_count` |
| `wicked.estate.rule.ingested` | `core:crates/wicked-governance/src/events.rs` (const) | Every rule `wicked-core rules ingest` registers (after its store commit; JSON-bundle and markdown-doc lanes) | `rule_id`, `rule_type`, `severity`, `retired`, `source`, `ref`, `confidence` — classifications only, never `rule.statement` |
| `wicked.estate.rule.retired` | `core:crates/wicked-governance/src/events.rs` (const) | `retire_rule` after its store commit — only on an actual state change (re-retiring emits nothing) | `rule_id`, `rule_type`, `severity`, `source`, `ref` |

#### `garden` events — wicked-garden registry (`scripts/_bus.py` BUS_EVENT_MAP is the contract)

| Event type | Declared / emitted at | Trigger / description | Key payload fields |
|---|---|---|---|
| `wicked.garden.amendment.appended` | `garden:scripts/_bus.py` (registry) | Phase amendment appended to amendments.jsonl (Site W6 cutover) | — |
| `wicked.garden.archetype.advanced` | `garden:scripts/_bus.py` (registry) | v11 archetype phase approved + (when present) next phase named | — |
| `wicked.garden.archetype.classified` | `garden:scripts/_bus.py` (registry) | v11 prompt classified into work-shape archetype set (LLM or regex tier) | — |
| `wicked.garden.archetype.completed` | `garden:scripts/_bus.py` (registry) | v11 archetype final phase approved (project is_complete) | — |
| `wicked.garden.archetype.created` | `garden:scripts/_bus.py` (registry) | v11 archetype-mode project created (carries v11_archetype + initial phase_plan) | — |
| `wicked.garden.archetype.hard_gate_passed` | `garden:scripts/_bus.py` (registry) | v11 archetype hard gate (cutover/mitigate/etc.) passed with confirmed_by + evidence | — |
| `wicked.garden.compliance.failed` | `garden:scripts/_bus.py` (registry) | Compliance check failed for a framework | — |
| `wicked.garden.compliance.passed` | `garden:scripts/_bus.py` (registry) | Compliance check passed for a framework | — |
| `wicked.garden.condition.marked_cleared` | `garden:scripts/_bus.py` (registry) | Condition verification flipped to verified=True via mark_cleared() (Site 5 cutover) | — |
| `wicked.garden.condition.resolved` | `garden:scripts/_bus.py` (registry) | Mechanical CONDITIONAL finding resolved via crew:resolve skill (verdict unchanged) | — |
| `wicked.garden.consensus.evidence_recorded` | `garden:scripts/_bus.py` (registry) | Consensus rejection evidence written to consensus-evidence.json (audit trail) | — |
| `wicked.garden.consensus.gate_completed` | `garden:scripts/_bus.py` (registry) | Consensus gate verdict written to reviewer-report.md (append or create) | — |
| `wicked.garden.consensus.gate_pending` | `garden:scripts/_bus.py` (registry) | Pending consensus gate placeholder written to reviewer-report.md (evaluation failed) | — |
| `wicked.garden.consensus.report_created` | `garden:scripts/_bus.py` (registry) | Consensus gate report written to consensus-report.json | — |
| `wicked.garden.convergence.transition_recorded` | `garden:scripts/_bus.py` (registry) | Convergence-log transition recorded for an artifact (Site W8 cutover) | — |
| `wicked.garden.council.voted` | `garden:scripts/_bus.py` (registry) | Council evaluation completed with model votes | — |
| `wicked.garden.coverage.changed` | `garden:scripts/_bus.py` (registry) | Test coverage metrics changed | — |
| `wicked.garden.crew.inline_review_context_recorded` | `garden:scripts/_bus.py` (registry) | Inline-HITL gate review evidence recorded by solo_mode (Site W1 cutover) | — |
| `wicked.garden.crew.legacy_adopted` | `garden:scripts/_bus.py` (registry) | Legacy beta.3 → v6.0 project migration applied via adopt_legacy.py (audit marker) | — |
| `wicked.garden.crew.qe_evaluator_migrated` | `garden:scripts/_bus.py` (registry) | qe-evaluator → gate-adjudicator rename applied via migrate_qe_evaluator_name.py (audit marker) | — |
| `wicked.garden.crew.yolo_revoked` | `garden:scripts/_bus.py` (registry) | Yolo auto-approval revoked due to scope-increase mutation (audit + observability) | — |
| `wicked.garden.dispatch.log_entry_appended` | `garden:scripts/_bus.py` (registry) | HMAC-signed dispatch-log.jsonl entry appended (orphan-check sentinel) | — |
| `wicked.garden.fact.extracted` | `garden:scripts/_bus.py` (registry) | Structured fact extracted from conversation (consumed by the garden-run auto-memorize drain -> estate memory) | — |
| `wicked.garden.gate.blocked` | `garden:scripts/_bus.py` (registry) | Gate returned REJECT — phase advancement blocked | — |
| `wicked.garden.gate.decided` | `garden:scripts/_bus.py` (registry) | Gate returned APPROVE, CONDITIONAL, or REJECT | — |
| `wicked.garden.guard.surfaced` | `garden:scripts/_bus.py` (registry) | Autonomous session-close guard pipeline surfaced findings (Issue #448) | — |
| `wicked.garden.hitl.decision_recorded` | `garden:scripts/_bus.py` (registry) | HITL pause-decision evidence recorded by hitl_judge.write_hitl_decision_evidence (Site W5 cutover) | — |
| `wicked.garden.log.rotated` | `garden:scripts/_bus.py` (registry) | Log file rotated by log_retention.rotate_if_needed (audit marker) | — |
| `wicked.garden.loom.parity_mismatched` | `garden:scripts/_bus.py` (registry) | Loom hard-gate verdict differs from the in-process gate result (diagnostic: parity mirror) | — |
| `wicked.garden.modernize.gap_emitted` | `garden:scripts/_bus.py` (registry) | Legacy stack class is planned/none/unknown — capability-gap task emitted instead of a fabricated migration | — |
| `wicked.garden.outgov.pattern_drift_detected` | `garden:scripts/_bus.py` (registry) | Pattern-conformance check found drift between session output and a  | — |
| `wicked.garden.outgov.policy_violation_found` | `garden:scripts/_bus.py` (registry) | Per-turn policy compliance check surfaced a violation (garden#984);  | — |
| `wicked.garden.persona.contributed` | `garden:scripts/_bus.py` (registry) | Persona contributed a perspective in a brainstorm round | — |
| `wicked.garden.phase.auto_advanced` | `garden:scripts/_bus.py` (registry) | Phase auto-advanced for low-complexity project (audit trail) | — |
| `wicked.garden.project.completed` | `garden:scripts/_bus.py` (registry) | Crew project completed (final phase approved) | — |
| `wicked.garden.project.complexity_scored` | `garden:scripts/_bus.py` (registry) | Complexity score computed for a project | — |
| `wicked.garden.project.created` | `garden:scripts/_bus.py` (registry) | New crew project created with complexity scoring | — |
| `wicked.garden.quality.drift_detected` | `garden:scripts/_bus.py` (registry) | Cross-session quality metric drifted past baseline threshold (special-cause or >=15% drop) | — |
| `wicked.garden.reeval.addendum_appended` | `garden:scripts/_bus.py` (registry) | Re-eval addendum appended to per-phase + project-root JSONL logs (Site W7 cutover; dual-file projection) | — |
| `wicked.garden.review.semantic_gap_recorded` | `garden:scripts/_bus.py` (registry) | Semantic-gap report persisted at review phase (Site W10a cutover) | — |
| `wicked.garden.rework.triggered` | `garden:scripts/_bus.py` (registry) | Rework initiated after gate REJECT or CONDITIONAL | — |
| `wicked.garden.scenario.run` | `garden:scripts/_bus.py` (registry) | Test scenario executed with pass/fail result | — |
| `wicked.garden.security.finding_raised` | `garden:scripts/_bus.py` (registry) | Security review raised a finding | — |
| `wicked.garden.sentinel.claim_unverified` | `garden:scripts/_bus.py` (registry) | Sentinel found a claim that could not be independently verified (skip-is-evidence signal) | — |
| `wicked.garden.sentinel.prepush_blocked` | `garden:scripts/_bus.py` (registry) | Pre-push hook blocked a commit due to a failed sentinel invariant check | — |
| `wicked.garden.sentinel.unverified_task_done` | `garden:scripts/_bus.py` (registry) | TaskCompleted hook found a done-claim that could not be independently verified (skip-is-evidence signal) | — |
| `wicked.garden.session.started` | `garden:scripts/_bus.py` (registry) | Brainstorm or council session started | — |
| `wicked.garden.session.synthesis_ready` | `garden:scripts/_bus.py` (registry) | All expected Round 1 personas contributed or timeout elapsed — facilitator may synthesize | — |
| `wicked.garden.session.synthesized` | `garden:scripts/_bus.py` (registry) | Session synthesis completed | — |
| `wicked.garden.subagent.engaged` | `garden:scripts/_bus.py` (registry) | Specialist subagent engagement recorded by subagent_lifecycle (Site W9b cutover) | — |

#### `gate` events — governed evaluator round-trip (wicked-core engine)

| Event type | Declared / emitted at | Trigger / description | Key payload fields |
|---|---|---|---|
| `wicked.gate.eval.requested` | `core:src/cli_runner.rs` (const)<br>`garden:scripts/_bus.py` (registry) | Governed evaluator bus round-trip — request (evaluator≠creator); `domain` stamp `wicked-core` | evaluation request (run/gate ids + material refs) |
| `wicked.gate.eval.responded` | `core:src/cli_runner.rs` (const — **no emit seam**)<br>`garden:scripts/_bus.py` (registry) | Governed evaluator bus round-trip — response; `domain` stamp `wicked-core` | evaluation verdict for the paired request |

#### `interactive` events — wicked-interactive registry (`src/service/events.js` EVENT_TYPES is the contract)

| Event type | Declared / emitted at | Trigger / description | Key payload fields |
|---|---|---|---|
| `wicked.interactive.artifact.created` | `interactive:src/artifact/create.js` (emit) | Artifact scaffolded via the wicked-interactive CLI (`src/artifact/create.js`) | artifact/document ids |
| `wicked.interactive.artifact.published` | `interactive:src/artifact/publish.js` (emit) | Artifact published (`src/artifact/publish.js`) | artifact/document ids |
| `wicked.interactive.artifact.validation_failed` | `interactive:src/artifact/validate.js` (emit) | Artifact failed validation (`src/artifact/validate.js`) | artifact id + failure detail |
| `wicked.interactive.chat.posted` | `crew:packages/crew/src/interactive/chat-events.ts` (mirror)<br>`interactive:src/service/events.js` (registry) | subdomain `chat`; owners: ui, agent; UI-emittable | — |
| `wicked.interactive.demo.requested` | `interactive:src/service/events.js` (registry) | subdomain `demo`; owners: ui, agent; UI-emittable | — |
| `wicked.interactive.doc.created` | `crew:packages/crew/src/interactive/draft-events.ts` (mirror)<br>`interactive:src/artifact/create.js` (emit)<br>`interactive:src/service/events.js` (registry) | subdomain `docs`; owners: service | — |
| `wicked.interactive.doc.retired` | `interactive:src/service/events.js` (registry) | subdomain `docs`; owners: service | — |
| `wicked.interactive.draft.completed` | `crew:packages/crew/src/interactive/draft-events.ts` (mirror)<br>`interactive:src/service/events.js` (registry) | subdomain `generation`; owners: agent, crew | — |
| `wicked.interactive.edit.completed` | `crew:packages/crew/src/interactive/edit-events.ts` (mirror)<br>`interactive:src/service/events.js` (registry) | subdomain `feedback`; owners: agent, crew | — |
| `wicked.interactive.error.raised` | `interactive:src/service/events.js` (registry) | subdomain `error`; owners: service | — |
| `wicked.interactive.export.generated` | `interactive:src/service/events.js` (registry) | subdomain `export`; owners: service | — |
| `wicked.interactive.export.requested` | `interactive:src/service/events.js` (registry) | subdomain `export`; owners: service | — |
| `wicked.interactive.export.reviewed` | `interactive:src/service/events.js` (registry) | subdomain `export`; owners: agent | — |
| `wicked.interactive.feedback.processed` | `crew:packages/crew/src/interactive/edit-events.ts` (mirror)<br>`interactive:src/service/events.js` (registry) | subdomain `feedback`; owners: service | — |
| `wicked.interactive.feedback.submitted` | `interactive:src/service/events.js` (registry) | subdomain `feedback`; owners: ui; UI-emittable | — |
| `wicked.interactive.question.answered` | `interactive:src/service/events.js` (registry) | subdomain `chat`; owners: ui; UI-emittable | — |
| `wicked.interactive.review.completed` | `interactive:src/service/events.js` (registry) | subdomain `review`; owners: agent, crew | — |
| `wicked.interactive.review.requested` | `interactive:src/service/events.js` (registry) | subdomain `review`; owners: ui, agent; UI-emittable | — |
| `wicked.interactive.source.attached` | `interactive:src/service/events.js` (registry) | subdomain `sources`; owners: ui; UI-emittable | — |
| `wicked.interactive.source.removed` | `interactive:src/service/events.js` (registry) | subdomain `sources`; owners: ui; UI-emittable | — |
| `wicked.interactive.source.updated` | `interactive:src/service/events.js` (registry) | subdomain `sources`; owners: agent | — |
| `wicked.interactive.status.posted` | `crew:packages/crew/src/interactive/draft-events.ts` (mirror)<br>`interactive:src/service/events.js` (registry) | subdomain `status`; owners: agent, service, crew | — |
| `wicked.interactive.status.requested` | `interactive:src/service/events.js` (registry) | subdomain `status`; owners: ui; UI-emittable | — |
| `wicked.interactive.theme.learned` | `interactive:src/service/events.js` (registry) | subdomain `theme`; owners: service | — |
| `wicked.interactive.theme.requested` | `interactive:src/service/events.js` (registry) | subdomain `theme`; owners: ui, agent; UI-emittable | — |
| `wicked.interactive.version.created` | `interactive:src/service/events.js` (registry) | subdomain `versions`; owners: service | — |

#### `qe` events — QE acceptance gate + lifecycle (garden gate CLI, wicked-ledger)

| Event type | Declared / emitted at | Trigger / description | Key payload fields |
|---|---|---|---|
| `wicked.qe.deploy.completed` | `garden:scripts/qe/lib/gate.mjs` (emit) | Deploy signal alongside a PASS | `run_id`, `project_id` |
| `wicked.qe.gate.conditional` | `garden:scripts/qe/lib/gate.mjs` (emit) | CONDITIONAL or SYSTEM_ERROR | same 8 fields as `wicked.qe.gate.passed` |
| `wicked.qe.gate.failed` | `garden:scripts/qe/lib/gate.mjs` (emit) | Acceptance gate FAIL | same 8 fields as `wicked.qe.gate.passed` |
| `wicked.qe.gate.passed` | `garden:scripts/qe/lib/gate.mjs` (emit) | Acceptance gate PASS (garden qe gate CLI) | `run_id`, `context`, `gate_verdict`, `exit_code`, `verdict_summary`, `mode`, `completed_at`, `scenario_count` |
| `wicked.qe.release.assessed` | `garden:scripts/_bus.py` (registry) | Release readiness verdict assessed against ledger evidence window | — |
| `wicked.qe.scenario.authored` | `garden:scripts/_bus.py` (registry) | Scenario file authored from a production incident; queues a human review task | — |

#### `team` events — team model on the bus (wicked-core `src/team/events.rs`, DES-TEAMING-002 §6); `domain` stamp `wicked-core`, subdomain `core.team`; one owner per type (E engine, S supervisor, R attempt runner)

| Event type | Declared / emitted at | Trigger / description | Key payload fields |
|---|---|---|---|
| `wicked.team.advice.answered` | `core:src/team/events.rs` (const — **no emit seam**) | R: the PA's `ADVICE` line at the end of its turn | `raise_seq`, `answered_in`, `finding_id`, `disposition`, `reason`; key: ord, attempt, `raise_seq`, `answered_in`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.advice.delivered` | `core:src/team/events.rs` (const — **no emit seam**) | R: one row per finding per delivery (mid-turn steer, step boundary, attempt end) | `raise_seq`, `finding_id`, `delivery_id`, `steer_id`, `channel`, `outcome`, `detail`; key: ord, attempt, `raise_seq`, `delivery_id`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.change.requested` | `core:src/team/events.rs` (const — **no emit seam**) | S: a member asks for plan steps | `change_id`, `change_seq`, `steps`, `reason`; key: `change_id` (minted from `change_seq`); plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.checkpoint.reached` | `core:src/team/events.rs` (const — **no emit seam**) | R (carrier): terminal `tool_call_update` of a team unit | `seq`, `tool_call_id`, `kind`, `title`, `status`, `paths`; key: ord, attempt, `seq`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.council.called` | `core:src/team/events.rs` (const — **no emit seam**) | S: an unresolved HIGH or a member-step dispute goes to a one-off council | `subject`, `finding_id`, `trigger`, `question`, `positions`, `evidence`, `excluded_seats`, `transcript`; key: ord, attempt, `subject`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.council.ruled` | `core:src/team/events.rs` (const — **no emit seam**) | S: the verdict of the council it convened | `subject`, `verdict`, `reason`, `task_id`, `consensus`, `agreement_pct`, `dissent`, `returned`, `seated`; key: ord, attempt, `subject`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.finding.raised` | `core:src/team/events.rs` (const — **no emit seam**) | S: a confirmed, above-bar, first-seen finding | `raise_seq`, `finding_id`, `member_id`, `severity`, `path`, `line`, `evidence`, `claim`, `suggestion`, `tree`, `in_diff`, `corroborated_by`; key: ord, attempt, `raise_seq`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.finding.settled` | `core:src/team/events.rs` (const — **no emit seam**) | S: the hold round (held / withdrawn) or re-confirmation (superseded) | `raise_seq`, `finding_id`, `status`, `reason`, `final_line`; key: ord, attempt, `raise_seq`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.gate.decided` | `core:src/team/events.rs` (const — **no emit seam**) | E: a gate decided (the fold, or a human decision after `confirm_gate`; required transition) | `gate_id`, `kind`, `decision`, `combined`, `team_pause`, `unresolved`; key: `gate_id`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.gate.opened` | `core:src/team/events.rs` (const — **no emit seam**) | E: a gate opened (`unit_review`, `plan_approval`, `team_dispute`, `team_transport`; required transition) | `gate_id`, `kind` + kind fields; key: `gate_id`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.help.answered` | `core:src/team/events.rs` (const — **no emit seam**) | S: a member answers a help request | `help_id`, `answer_id`, `answer`, `evidence`; key: `help_id`, `answer_id`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.help.requested` | `core:src/team/events.rs` (const — **no emit seam**) | R: the PA asks the team (`HELP:` line) | `help_id`, `help_seq`, `question`, `context`; key: `help_id` (minted from `help_seq`, never the question); plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.ledger.folded` | `core:src/team/events.rs` (const — **no emit seam**) | S: the final pass folded the attempt's stream into its TeamLedger | `final_pass`, `ledger`, `transport`, `transcript`; key: ord, attempt; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.member.joined` | `core:src/team/events.rs` (const — **no emit seam**) | S: a monitor session opened (or failed to) | `member_id`, `open_seq`, `seat`, `role`, `status`, `reason`, `error`; key: ord, attempt, `member_id`, `open_seq`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.member.left` | `core:src/team/events.rs` (const — **no emit seam**) | S: a monitor session closed (completed, budget exhausted, failed, timed out) | `member_id`, `open_seq`, `seat`, `status`, `batches`, `error`; key: ord, attempt, `member_id`, `open_seq`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.path.ended` | `core:src/team/events.rs` (const — **no emit seam**) | E: the run reached a terminal state | `status`; key: run; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.path.scored` | `core:src/team/events.rs` (const — **no emit seam**) | E: intent score at plan time; diff re-score from the supervisor's `TeamRescored` | `score_source`, `basis`, `score`, `deterministic`, `reasons`, `model`, `signals`, `plan`, `tree`; key: `score_source`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.path.started` | `core:src/team/events.rs` (const — **no emit seam**) | E: launch admitted, PA seat known (required transition) | `cli`, `selection`, `roster`, `request`, `workflow`, `plan`; key: run; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.plan.accepted` | `core:src/team/events.rs` (const — **no emit seam**) | E: composed, floor-filled, approved or auto-released (required transition) | `plan_rev`, `workflow_id`, `band`, `high_risk`, `mode`, `steps`, `override`, `proposal_id`, `touch` (≤64, omitted when empty), `touch_truncated` (only when cut), `touch_source` (`user`/`pa_scope`/`floor_default`/`none`; absent on an old row), `rules` (`[{id, outcome: applied/recalled/overridden}]`, the testing rules the rev was composed under; omitted when empty); a floor-added step may carry `floor_rule`; key: `plan_rev`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.plan.proposed` | `core:src/team/events.rs` (const — **no emit seam**) | E: a plan or plan change was submitted (command or step result) | `proposal_id`, `base_rev`, `kind`, `preset`, `steps`, `monitors`, `asks`, `touch`, `override`, `rationale`; key: `proposal_id`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.plan.refused` | `core:src/team/events.rs` (const — **no emit seam**) | E: compose refused a proposal; the run keeps its accepted rev | `proposal_id`, `base_rev`, `reason`; key: `proposal_id`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.plan.revised` | `core:src/team/events.rs` (const — **no emit seam**) | E: the plan grew (floor raised, PA added, member request) | `plan_rev`, `proposal_id`, `reason`, `from_band`, `to_band`, `high_risk`, `added`; key: `plan_rev`; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.step.claimed` | `core:src/team/events.rs` (const — **no emit seam**) | R: before the step's turn starts | `step_id`, `role`, `kind`, `phase`, `criterion`, `baseline_tree`, `repo`, `code_graph_db`; key: `step_id`, attempt, by; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.step.completed` | `core:src/team/events.rs` (const — **no emit seam**) | R: the step's turn returned | `step_id`, `status`, `tree`, `output_bytes`, `output_ref`; key: `step_id`, attempt, by; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |
| `wicked.team.step.reviewed` | `core:src/team/events.rs` (const — **no emit seam**) | R: the PA accepted or rejected a member's step (`STEP` line) | `step_id`, `verdict`, `to`, `reason`; key: `step_id`, attempt; plus the envelope `run_id`, `ord`, `attempt`, `by`, `at`, `re` |

#### `test` events — legacy-stable QE-lifecycle spelling kept at the wicked-testing retirement — the `domain` stamp is `qe`

| Event type | Declared / emitted at | Trigger / description | Key payload fields |
|---|---|---|---|
| `wicked.test.evidence.captured` | `ledger:lib/bus-emit.mjs` (emit) | Evidence written for a run (ledger `verdicts.create` with `vault_payload_sha`; union payload) | `project_id`, `run_id`, `evidence_path`, `qe_version` |
| `wicked.test.run.completed` | `ledger:lib/bus-emit.mjs` (emit) | Test run finishes (ledger `runs.update`, `finished_at` set) | `run_id`, `project_id`, `scenario_id` |
| `wicked.test.run.started` | `ledger:lib/bus-emit.mjs` (emit) | Test run begins (ledger `runs.create`) | `run_id`, `project_id`, `scenario_id`, `started_at` |
| `wicked.test.scenario.authored` | `ledger:lib/bus-emit.mjs` (emit) | Scenario file created/updated (ledger `scenarios.create`) | `scenario_id`, `project_id`, `format_version` |
| `wicked.test.strategy.generated` | `ledger:lib/bus-emit.mjs` (emit) | Test strategy produced (ledger `strategies.create`) | `strategy_id`, `project_id`, `qe_version` |
| `wicked.test.verdict.created` | `garden:scripts/_bus.py` (registry)<br>`ledger:lib/bus-emit.mjs` (emit) | Verdict recorded (ledger `verdicts.create`; garden qe reviewer) | `verdict_id`, `run_id`, `verdict`, `reviewer` |

<!-- END GENERATED EVENT-CATALOG TABLES (AW-21) -->

<!-- historical -->
#### wicked-brain events (retired)

wicked-brain retired into wicked-estate (2026-08, Phase 5-S7); the
`wicked.brain.memory.*` / `wicked.brain.knowledge.*` events from the v1 catalog
are **no longer emitted** by any live producer.
<!-- /historical -->

### Example Wire Format

```json
{
  "event_id": 42,
  "event_type": "wicked.test.run.completed",
  "source_plugin": "wicked-ledger",
  "payload": {
    "run_id": "run-abc123",
    "project_id": "proj-xyz",
    "scenario_id": "scen-456",
    "status": "passed",
    "started_at": "2026-08-29T10:14:02Z",
    "finished_at": "2026-08-29T10:14:04Z",
    "evidence_path": ".wicked-qe/evidence/run-abc123",
    "qe_version": "0.3.0"
  },
  "schema_version": "1.0.0",
  "idempotency_key": "550e8400-e29b-41d4-a716-446655440000",
  "emitted_at": 1744393800000,
  "expires_at": 1744652600000,
  "dedup_expires_at": 1744480200000,
  "metadata": {
    "hostname": "dev-machine",
    "node_version": "v20.11.0"
  }
}
```

---

## 6. Registration Contracts

### Provider Registration

A plugin registers as a provider to declare which event types it will emit.

**CLI**:
```bash
wicked-bus register \
  --role provider \
  --plugin wicked-ledger \
  --events "wicked.test.run.started,wicked.test.run.completed,wicked.test.run.failed" \
  --schema-version 1.0.0
```

**Response (stdout)**:
```json
{
  "subscription_id": "a1b2c3d4-...",
  "plugin": "wicked-ledger",
  "role": "provider",
  "registered_at": 1744393800000
}
```

**Side effect**: a JSON sidecar is written to `~/.something-wicked/wicked-bus/providers/<plugin-name>.json`.
This file is informational only (human-readable inspection). The authoritative record is the
`subscriptions` table row.

**Provider sidecar format**:
```json
{
  "subscription_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "plugin": "wicked-ledger",
  "role": "provider",
  "event_types": [
    "wicked.test.run.started",
    "wicked.test.run.completed",
    "wicked.test.run.failed"
  ],
  "schema_version": "1.0.0",
  "registered_at": "2026-04-11T18:30:00.000Z",
  "registered_at_ms": 1744393800000
}
```

### Subscriber Registration

A plugin registers as a subscriber to receive events matching a filter.

**CLI**:
```bash
wicked-bus register \
  --role subscriber \
  --plugin my-consumer \
  --filter "wicked.test.run.*" \
  --cursor-init latest
```

**Response (stdout)**:
```json
{
  "subscription_id": "b2c3d4e5-...",
  "cursor_id": "c3d4e5f6-...",
  "plugin": "my-consumer",
  "role": "subscriber",
  "filter": "wicked.test.run.*",
  "cursor_init": "latest",
  "last_event_id": 99,
  "registered_at": 1744393800000
}
```

### Cursor Initialization Modes

| Mode | Behavior | `last_event_id` initial value |
|------|----------|-------------------------------|
| `oldest` | Receive all non-expired events from the beginning of the log | `0` |
| `latest` | Receive only events emitted after registration | `MAX(event_id)` from `events`, or `0` if empty |

### Filter Semantics (v1)

Filters are evaluated against `event_type` at poll time:

```javascript
function matchesFilter(eventType, filter) {
  if (filter === eventType) return true;                    // exact match
  if (filter.endsWith('.*')) {
    const prefix = filter.slice(0, -2);                    // strip .*
    if (eventType.startsWith(prefix + '.')) {
      const remainder = eventType.slice(prefix.length + 1);
      return !remainder.includes('.');                      // single-level only
    }
  }
  return false;
}
```

| Filter | Matches | Does Not Match |
|--------|---------|---------------|
| `wicked.test.run.completed` | `wicked.test.run.completed` only | `wicked.test.run.started` |
| `wicked.test.run.*` | `wicked.test.run.completed`, `wicked.test.run.started`, `wicked.test.run.failed` | `wicked.test.verdict.created` |
| `wicked.crew.phase.*` | `wicked.crew.phase.completed`, `wicked.crew.phase.started` | `wicked.crew.project.completed` |

**IMPORTANT**: `wicked.test.*` does **NOT** match `wicked.test.run.completed` because the wildcard
is single-level only and all v1 catalog events are four-segment. Use `wicked.test.run.*` to match
all run events. Multi-level wildcards (`wicked.**`) are deferred to v2.

### Deregistration

```bash
wicked-bus deregister --subscription-id <uuid>
```

**Behavior**:
1. Sets `subscriptions.deregistered_at = now()` for the given `subscription_id`
2. For subscribers: soft-deletes associated cursor rows (sets `cursors.deregistered_at`, NOT hard-delete)
3. Removes the provider JSON sidecar from `providers/` directory (if provider role)
4. Events already in the log are unaffected and can be re-consumed if the plugin re-registers

**Response**:
```json
{"deregistered": true, "subscription_id": "...", "deregistered_at": 1744393800000}
```

---

## 7. Delivery Semantics

### At-Least-Once Delivery

wicked-bus guarantees at-least-once delivery per subscriber via the cursor mechanism:

1. Subscriber calls poll (CLI or API)
2. wicked-bus queries:
   ```sql
   SELECT * FROM events
   WHERE event_id > :last_event_id
     AND expires_at > :now
     AND <filter matches event_type>
   ORDER BY event_id ASC
   LIMIT :batch_size
   ```
3. Events are delivered to the subscriber (NDJSON to stdout or returned from API)
4. Subscriber processes events and calls `wicked-bus ack --cursor-id X --last-event-id N`
5. wicked-bus atomically updates:
   ```sql
   UPDATE cursors SET last_event_id = N, acked_at = :now WHERE cursor_id = X
   ```
6. Next poll starts from `last_event_id = N + 1`

**Cursor advancement**: with the API (`poll`, `ack`) it is explicit, the subscriber must ack. The CLI's
`subscribe` acks each event itself once it has printed it, unless `--no-ack` is given.

### Poll Parameters

| Parameter | Default | Description |
|-----------|---------|-------------|
| `poll_interval_ms` | 1000 ms | Frequency of poll loop in CLI subscribe mode |
| `batch_size` | 100 | Maximum events returned per poll call |

### Retry on Crash

When a subscriber crashes before acking:

1. The `cursors` row retains `last_event_id` at the last successfully acked value
2. On restart, subscriber polls from `last_event_id + 1`
3. Events delivered but not acked are re-delivered (at-least-once guarantee holds)
4. Subscriber **must** use `idempotency_key` to detect and discard re-delivered events

### Subscriber-Side Idempotency Pattern

```javascript
const processed = new Set(); // or LRU cache with TTL = dedup_ttl_hours

for (const event of deliveredEvents) {
  if (processed.has(event.idempotency_key)) continue; // duplicate, discard
  await handleEvent(event);
  processed.add(event.idempotency_key);
  await ack(cursorId, event.event_id);
}
```

Use an LRU cache (not an unbounded Set) for long-running subscribers.

### Two-Timer TTL Semantics

Every event row carries two independent expiry timestamps:

| Column | Formula | Config Key | Default | Purpose |
|--------|---------|-----------|---------|---------|
| `expires_at` | `emitted_at + (ttl_hours * 3_600_000)` | `ttl_hours` | 72h | **Lifetime**: the only sweep key. An expired event an active cursor still owes follows `unacked_policy` (`retain` default / `archive` / `discard`) |
| `dedup_expires_at` | `emitted_at + (dedup_ttl_hours * 3_600_000)` | `dedup_ttl_hours` | 24h | **Idempotency window**: a reused key is WB-002 until this time; afterwards emit releases the key from the still-living row |

**Amended 2026-10 (FND-BUS-01, wicked-bus#101):** the sweep used to delete rows at
`dedup_expires_at` (T+24h), dropping events an offline consumer never acked. It now keys on
`expires_at`, never sweeps an owed event under the default `retain` policy, reports what it
retained/archived/discarded per cursor, and `poll()` no longer filters on `expires_at`.

Config validation must enforce `dedup_ttl_hours <= ttl_hours`.

### Background TTL Sweep

`lib/sweep.js` runs on a configurable interval:

```javascript
export function startSweep(db, config) {
  const intervalMs = config.sweep_interval_minutes * 60_000;
  return setInterval(() => runSweep(db, config), intervalMs);
}

function runSweep(db, config) {
  const now = Date.now();
  const txn = db.transaction(() => {
    if (config.archive_mode) {
      db.prepare(
        'INSERT OR IGNORE INTO events_archive SELECT * FROM events WHERE dedup_expires_at < ?'
      ).run(now);
    }
    const result = db.prepare(
      'DELETE FROM events WHERE dedup_expires_at < ?'
    ).run(now);
    return result.changes;
  });
  const count = txn();
  if (count > 0) debug(`[wicked-bus sweep] purged ${count} expired event rows`);
}
```

Default sweep interval: **15 minutes**. The sweep runs in-process when the CLI `subscribe` command
is active. For library/headless usage, the embedding process must call `startSweep`. A v2 daemon
model is planned for moving this out-of-process.

### Deduplication

`idempotency_key UNIQUE` in SQLite is the primary deduplication mechanism. When a producer emits
with a key that already exists:

```javascript
try {
  const result = insertStmt.run(params);
  return { event_id: result.lastInsertRowid, idempotency_key: params.idempotency_key };
} catch (err) {
  if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
    const original = db.prepare(
      'SELECT event_id FROM events WHERE idempotency_key = ?'
    ).get(params.idempotency_key);
    throw new WBError('WB-002', 'DUPLICATE_EVENT', {
      original_event_id: original?.event_id,
      idempotency_key: params.idempotency_key,
    });
  }
  throw err;
}
```

The dedup window is controlled by `dedup_ttl_hours`. Once `dedup_expires_at < now`, the row is swept
and the key is freed — a new event with the same `idempotency_key` is accepted as a new write.

---

## 8. CLI Reference

All commands write structured JSON to stdout on success. Errors are written as JSON to stderr with a
non-zero exit code.

### Global Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--db-path <path>` | string | resolved data dir | Override database location |
| `--json` | boolean | false | Force JSON output for human-readable commands |
| `--log-level <level>` | string | `warn` | Override log level for this invocation |

---

### `wicked-bus init`

Initialize the wicked-bus data directory and SQLite database. (AC-1, AC-2)

```bash
wicked-bus init [--data-dir <path>] [--force]
```

| Flag | Description |
|------|-------------|
| `--data-dir <path>` | Override data directory (default: platform-resolved per Section 12) |
| `--force` | Re-initialize even if already initialized (non-destructive; schema migration safe) |

**Behavior**:
1. Resolve and create data directory (recursive mkdir)
2. Open SQLite at `<data-dir>/bus.db`
3. Apply `schema.sql` (idempotent)
4. Write `config.json` with defaults if not present
5. Confirm PRAGMAs: `journal_mode=WAL`, `synchronous=NORMAL`

**stdout**:
```json
{"initialized": true, "data_dir": "/Users/alice/.something-wicked/wicked-bus", "db_path": "...bus.db"}
```

**Exit codes**: 0 success, 1 error

---

### `wicked-bus emit`

Emit an event to the bus. (AC-3, AC-4, AC-13)

```bash
wicked-bus emit \
  --type <event_type> \
  --source <source_plugin> \
  --payload <json_string_or_@file> \
  [--idempotency-key <uuid>] \
  [--schema-version <semver>] \
  [--ttl-hours <number>] \
  [--metadata <json_string>]
```

| Flag | Required | Description |
|------|----------|-------------|
| `--type` | Yes | Event type (e.g. `wicked.test.run.completed`) |
| `--source` | Yes | Source plugin name |
| `--payload` | Yes | JSON string or `@/path/to/file` for file input |
| `--idempotency-key` | No | UUID; auto-generated if omitted |
| `--schema-version` | No | Default `"1.0.0"` |
| `--ttl-hours` | No | Per-event TTL override; default from `config.json` |
| `--metadata` | No | JSON string for metadata field |

**stdout (success)**:
```json
{"event_id": 42, "idempotency_key": "550e8400-..."}
```

**stderr (error)**:
```json
{"error": "WB-001", "code": "INVALID_EVENT_SCHEMA", "message": "missing required field: event_type"}
```

**Exit codes**: 0 success, 1 validation error (WB-001), 2 duplicate (WB-002), 4 disk full (WB-004)

---

### `wicked-bus subscribe`

Register a subscriber and enter a polling loop streaming NDJSON to stdout. (AC-14)

```bash
wicked-bus subscribe \
  --plugin <name> \
  --filter <event_type_pattern> \
  [--cursor-init <oldest|latest>] \
  [--cursor-id <uuid>] \
  [--poll-interval-ms <ms>] \
  [--batch-size <n>] \
  [--no-ack]
```

| Flag | Default | Description |
|------|---------|-------------|
| `--plugin` | required | Subscriber plugin name |
| `--filter` | required | Event type filter (exact or `wicked.X.Y.*` wildcard) |
| `--cursor-init` | `latest` | Cursor initialization mode for new subscriptions |
| `--cursor-id` | — | Resume existing subscription by cursor UUID; skips registration. If omitted and a subscription already exists for the `--plugin` + `--filter` pair, wicked-bus looks up and reuses the existing cursor. If no match exists, a new subscription is created using `--cursor-init`. |
| `--poll-interval-ms` | `1000` | Poll frequency in milliseconds |
| `--batch-size` | `100` | Max events per poll |
| `--no-ack` | false | Deliver without advancing cursor (observe-only mode) |

**Implicit cursor lookup rule**: When `--cursor-id` is omitted, wicked-bus queries `subscriptions` for an active row where `plugin = :plugin AND event_type_filter = :filter AND deregistered_at IS NULL`. If exactly one match is found, its associated cursor is reused. If multiple matches exist (plugin registered multiple times with same filter), wicked-bus returns an error and requires `--cursor-id` to disambiguate.

**stdout**: NDJSON — one JSON object per line per delivered event:
```
{"event_id":42,"event_type":"wicked.test.run.completed","source_plugin":"qe",...}
{"event_id":43,"event_type":"wicked.test.run.failed",...}
```

**Behavior on Ctrl-C**: graceful shutdown; cursor persisted at last acked `event_id`; exits 0.

**Exit codes**: 0 clean exit, 1 error, 3 WB-003 cursor behind TTL

---

### `wicked-bus status`

Show bus health and subscriber lag. (AC-15)

```bash
wicked-bus status [--json]
```

**stdout**:
```json
{
  "db_path": "/home/user/.something-wicked/wicked-bus/bus.db",
  "total_events": 1204,
  "oldest_event_id": 1,
  "newest_event_id": 1204,
  "events_by_type": {
    "wicked.test.run.completed": 88,
    "wicked.crew.phase.completed": 12
  },
  "subscribers": [
    {
      "subscription_id": "b2c3d4e5-...",
      "plugin": "my-consumer",
      "cursor_id": "c3d4e5f6-...",
      "last_event_id": 1198,
      "lag": 6,
      "last_acked_at": 1744393700000
    }
  ],
  "providers": [
    {
      "subscription_id": "a1b2c3d4-...",
      "plugin": "wicked-ledger",
      "event_types": ["wicked.test.run.started", "wicked.test.run.completed"]
    }
  ]
}
```

**Exit codes**: 0 success, 1 DB unreachable

---

### `wicked-bus replay`

Reset a subscriber cursor to replay events from a specific event ID. (AC-16)

```bash
wicked-bus replay \
  --cursor-id <uuid> \
  --from-event-id <n>
```

**Behavior**: Sets `last_event_id = from-event-id - 1` atomically. Logs the reset with operator
timestamp to the bus debug log.

**stdout**:
```json
{"replayed": true, "cursor_id": "...", "reset_to": 99, "from_event_id": 100}
```

**Exit codes**: 0 success, 1 cursor not found, 2 event ID below oldest available

---

### `wicked-bus cleanup`

Delete expired events and orphaned cursor rows. (AC-17)

```bash
wicked-bus cleanup [--dry-run] [--archive]
```

| Flag | Description |
|------|-------------|
| `--dry-run` | Print count of rows that would be deleted without modifying data |
| `--archive` | Move expired events to `events_archive` table before deleting |

**stdout**:
```json
{"events_deleted": 412, "cursors_removed": 2, "dry_run": false}
```

**Exit codes**: 0 success, 1 error

---

### `wicked-bus register`

Register a provider or subscriber. (AC-5, AC-6)

```bash
wicked-bus register \
  --role <provider|subscriber> \
  --plugin <name> \
  [--events <event_type,...>]          # provider only
  [--schema-version <semver>]          # provider only
  [--filter <event_type_pattern>]      # subscriber only
  [--cursor-init <oldest|latest>]      # subscriber only
```

See [Registration Contracts](#6-registration-contracts) for response formats.

**Exit codes**: 0 success, 1 validation error

---

### `wicked-bus deregister`

Deregister a provider or subscriber (soft delete). (AC-31)

```bash
wicked-bus deregister --subscription-id <uuid>
```

**stdout**:
```json
{"deregistered": true, "subscription_id": "...", "deregistered_at": 1744393800000}
```

**Exit codes**: 0 success, 1 not found

---

### `wicked-bus list`

List all registered providers and/or subscribers. (AC-18)

```bash
wicked-bus list \
  [--role <provider|subscriber>] \
  [--include-deregistered] \
  [--json]
```

| Flag | Description |
|------|-------------|
| `--role` | Filter by role; omit for all |
| `--include-deregistered` | Include soft-deleted records |
| `--json` | Output as JSON array instead of table |

**stdout (`--json`)**:
```json
[
  {
    "subscription_id": "a1b2c3d4-...",
    "plugin": "wicked-ledger",
    "role": "provider",
    "event_types": ["wicked.test.run.completed"],
    "schema_version": "1.0.0",
    "registered_at": 1744393800000,
    "deregistered_at": null
  }
]
```

**Exit codes**: 0 success, 1 error

---

### `wicked-bus ack`

Advance a subscriber cursor after successful processing. (AC-7)

```bash
wicked-bus ack --cursor-id <uuid> --last-event-id <n>
```

**Implementation** (`cmd-ack.js`):
```javascript
const stmt = db.prepare(
  'UPDATE cursors SET last_event_id = ?, acked_at = ? WHERE cursor_id = ?'
);
const txn = db.transaction((cursorId, lastEventId, now) => {
  const result = stmt.run(lastEventId, now, cursorId);
  if (result.changes === 0) throw new WBError('WB-006', 'CURSOR_NOT_FOUND');
});
txn(cursorId, lastEventId, Date.now());
```

**stdout**:
```json
{"acked": true, "cursor_id": "...", "last_event_id": 42}
```

**Exit codes**: 0 success, 1 cursor not found (WB-006)

---

## 9. Integration Patterns

<!-- historical: v1 integration pattern for the retired wicked-testing package (retired 2026-08, Phase 6) — kept as a record; the live QE emitters are wicked-garden's qe skills + wicked-ledger -->
### 9a. wicked-testing (`_emitEvent` Hook)

**Integration point**: `lib/domain-store.mjs`, inside the `DomainStore` class.

The existing `_emitEvent` method is a no-op stub reserved for this integration. Replace it with:

```javascript
// ─── Top of file, after existing imports ─────────────────────────────────────
let _wickedBusEmit = null;
let _wickedBusChecked = false;

async function _loadWickedBus() {
  if (_wickedBusChecked) return _wickedBusEmit;
  _wickedBusChecked = true;
  try {
    const mod = await import('wicked-bus');
    _wickedBusEmit = mod.emit;
  } catch (_) {
    _wickedBusEmit = null; // not installed — graceful degradation
  }
  return _wickedBusEmit;
}

// ─── Explicit event type mapping (inside DomainStore class) ──────────────────
// All catalog event types are four-segment: wicked.test.<noun>.<past-tense-verb>
// Do NOT construct event types dynamically from action strings.
const WICKED_BUS_EVENT_MAP = {
  'run.completed':      'wicked.test.run.completed',
  'run.started':        'wicked.test.run.started',
  'run.failed':         'wicked.test.run.failed',
  'verdict.created':    'wicked.test.verdict.created',
  'strategy.generated': 'wicked.test.strategy.generated',
  'scenario.authored':  'wicked.test.scenario.authored',
};

// ─── Replace the no-op _emitEvent stub ───────────────────────────────────────
_emitEvent(action, source, id, payload) {
  // Fire-and-forget: do not await; do not block the caller.
  const eventType = WICKED_BUS_EVENT_MAP[`${source}.${action}`]
    ?? `wicked.test.${source}.${action}`; // fallback for unmapped actions
  const eventPayload = { id, ...payload };

  Promise.race([
    _loadWickedBus().then(emit => {
      if (!emit) return;
      return emit({
        event_type: eventType,
        source_plugin: 'wicked-testing',
        payload: eventPayload,
      });
    }),
    new Promise(resolve => setTimeout(resolve, 50)), // 50ms hard timeout (AC-22)
  ]).catch(err => {
    if (process.env.DEBUG?.includes('wicked-bus')) {
      process.stderr.write(
        `[wicked-bus] not available, event dropped: ${eventType} — ${err.message}\n`
      );
    }
  });
  // Returns immediately — event write is async and non-blocking
}
```

**Graceful degradation** (AC-23): if `wicked-bus` is not installed or unavailable, `_loadWickedBus`
returns `null`, the `Promise.race` resolves to `undefined`, and the caller sees no error. The debug
log only fires when `DEBUG=wicked-bus` is set.

**Key properties**:
- `import('wicked-bus')` is attempted exactly once and cached (`_wickedBusChecked` flag)
- `Promise.race` with 50ms timeout: bus I/O never blocks test execution by more than 50ms
- No throw, no test failure, no change in observable test output
<!-- /historical -->

---

### 9b. wicked-garden (`phase_manager` Hook)

**Integration point**: `scripts/crew/phase_manager.py`, phase transition handlers.

```python
# ─── Add at top of phase_manager.py ──────────────────────────────────────────
import subprocess
import threading
import json as _json

def _emit_phase_event(event_type: str, project_id: str, phase_name: str,
                       extra: dict = None) -> None:
    """Fire-and-forget wicked-bus event. Never raises. 100ms timeout."""
    payload = {"projectId": project_id, "phaseName": phase_name}
    if extra:
        payload.update(extra)
    payload_str = _json.dumps(payload)

    def _emit():
        try:
            try:
                from wicked_bus import emit as _wb_emit
                _wb_emit(event_type=event_type, source_plugin="wicked-garden", payload=payload)
                return
            except ImportError:
                pass  # Fall through to subprocess

            subprocess.run(
                ["wicked-bus", "emit",
                 "--type", event_type,
                 "--source", "wicked-garden",
                 "--payload", payload_str],
                timeout=0.1,        # 100ms hard limit (AC-24)
                capture_output=True,
                check=False,        # Never raise on non-zero exit
            )
        except Exception as exc:
            logger.warning("[wicked-bus] emit failed, event dropped: %s — %s", event_type, exc)

    threading.Thread(target=_emit, daemon=True).start()
    # Do NOT .join() — caller returns immediately

# ─── Call sites ───────────────────────────────────────────────────────────────
def complete_phase(project_id, phase_name, duration_ms, deliverables):
    # ... existing gate logic ...
    _emit_phase_event("wicked.crew.phase.completed", project_id, phase_name,
                      extra={"duration_ms": duration_ms, "deliverables": deliverables})

def start_phase(project_id, phase_name):
    _emit_phase_event("wicked.crew.phase.started", project_id, phase_name)

def skip_phase(project_id, phase_name, reason):
    _emit_phase_event("wicked.crew.phase.skipped", project_id, phase_name,
                      extra={"reason": reason})
```

**Graceful degradation** (AC-25): daemon thread; 100ms subprocess timeout; `check=False`; all
exceptions caught and logged as `warning`. wicked-garden never fails due to bus unavailability.

---

<!-- historical: v1 integration pattern for the retired wicked-brain package (retired 2026-08, Phase 5-S7 — consolidated into wicked-estate); these events are no longer emitted -->
### 9c. wicked-brain (Knowledge Events)

**Integration point**: wherever wicked-brain writes a new memory chunk or updates its knowledge
index.

```python
def _emit_brain_event(event_type: str, chunk_id: str, tier: str,
                       tags: list, extra: dict = None) -> None:
    """Fire-and-forget. Never raises. 100ms timeout."""
    import json, subprocess, threading

    payload = {"chunkId": chunk_id, "tier": tier, "tags": tags}
    if extra:
        payload.update(extra)

    def _emit():
        try:
            subprocess.run(
                ["wicked-bus", "emit",
                 "--type", event_type,
                 "--source", "wicked-brain",
                 "--payload", json.dumps(payload)],
                timeout=0.1,
                capture_output=True,
                check=False,
            )
        except Exception as exc:
            import logging
            logging.getLogger("wicked-brain").debug(
                "[wicked-bus] not available, knowledge event dropped: %s — %s",
                event_type, exc
            )

    threading.Thread(target=_emit, daemon=True).start()

# Usage
_emit_brain_event("wicked.brain.memory.stored", chunk_id, tier, tags,
                  extra={"size_bytes": len(content)})
_emit_brain_event("wicked.brain.knowledge.updated", chunk_id="", tier="index",
                  tags=[], extra={"indexSize": index_size, "chunkCount": chunk_count})
```

**Graceful degradation** (AC-30): subprocess timeout or exception results in a single `debug`-level
log. No memory storage operation is affected by bus unavailability.
<!-- /historical -->

---

## 10. Failure Modes and Error Codes

### Error Code Table

| Code | Name | Trigger | CLI Exit Code | Behavior |
|------|------|---------|--------------|----------|
| WB-001 | `INVALID_EVENT_SCHEMA` | Missing required field, type violation, payload too large | 1 | Reject event; no DB write; structured error to stderr |
| WB-002 | `DUPLICATE_EVENT` | `idempotency_key` already exists in `events` table | 2 | Reject; return original `event_id`; no DB write |
| WB-003 | `CURSOR_BEHIND_TTL_WINDOW` | Subscriber cursor points before oldest available row | 3 | Return warning with oldest available `event_id`; do not auto-reset |
| WB-004 | `DISK_FULL` | SQLite write fails with `SQLITE_FULL` or `ENOSPC` | 4 | Reject event; do not corrupt DB; signal error to caller |
| WB-005 | `SCHEMA_VERSION_UNSUPPORTED` | Producer declares `schema_version` with major > 1 | 5 | Reject event; log mismatch; no DB write |
| WB-006 | `CURSOR_NOT_FOUND` | `ack` call references a `cursor_id` that does not exist or is deregistered | 6 | Reject ack; return error with cursor_id in context |

### Structured Error Format

All errors use the same JSON envelope (written to stderr for CLI; thrown as typed error for API):

```json
{
  "error": "WB-001",
  "code": "INVALID_EVENT_SCHEMA",
  "message": "missing required field: event_type",
  "context": {
    "received_fields": ["source_plugin", "payload"]
  }
}
```

### WB-001: INVALID_EVENT_SCHEMA

Triggered by `lib/validate.js` before any DB interaction. Validation rules:

- `event_type`: required; string; max 128 chars; matches `/^wicked\.[a-z0-9_]+(\.[a-z0-9_]+)*$/`
- `source_plugin`: required; string; max 64 chars
- `payload`: required; must be valid JSON-serializable object
- `schema_version`: if present, must match semver `/^\d+\.\d+\.\d+$/`
- Payload size: `JSON.stringify(payload).length <= config.max_payload_bytes`

### WB-002: DUPLICATE_EVENT

Caught in `lib/emit.js` on `SQLITE_CONSTRAINT_UNIQUE`. Returns the original `event_id` so callers
can idempotently confirm the event exists without a second write.

### WB-003: CURSOR_BEHIND_TTL_WINDOW

Returned by the poll path when `cursor.last_event_id < (MIN(event_id) - 1)`. The WB-003 check uses
`MIN(event_id)` from the **actual rows in the table** (not filtered by `expires_at`), because the
deletion trigger is `dedup_expires_at`, not `expires_at`.

Subscriber must either:
- Call `wicked-bus replay --cursor-id X --from-event-id <oldest_available>` to reset forward, or
- Halt and alert operators

### WB-004: DISK_FULL

Caught when SQLite write returns `SQLITE_FULL` or Node.js raises `ENOSPC`. wicked-bus:

1. Does NOT attempt to delete old events to make space (ring-buffer deferred to v2)
2. Closes and re-opens the DB connection to verify it is not corrupted
3. Returns WB-004 to the caller
4. Logs: `[wicked-bus] DISK_FULL: cannot write event, bus.db at capacity`

Callers in graceful-degradation mode swallow this error silently.

### WB-005: SCHEMA_VERSION_UNSUPPORTED

v1 bus accepts `schema_version` in the `1.x` range. Major version 2+ is rejected:

```javascript
const [major] = schemaVersion.split('.').map(Number);
if (major > MAX_SUPPORTED_SCHEMA_MAJOR) { // MAX_SUPPORTED_SCHEMA_MAJOR = 1
  throw new WBError('WB-005', 'SCHEMA_VERSION_UNSUPPORTED', {
    declared: schemaVersion,
    max_supported: '1.x',
  });
}
```

### WB-006: CURSOR_NOT_FOUND

The `ack` call references a `cursor_id` that does not exist or has `deregistered_at` set. The
cursor is not modified; the caller must re-register to obtain a new cursor.

### DB Locked / Concurrent Access

`PRAGMA busy_timeout = 5000` causes SQLite to retry for up to 5 seconds before returning
`SQLITE_BUSY`. Concurrent writes from multiple Node.js processes are safe under WAL mode.

### Schema Mismatch on Open

If `schema_migrations` contains a version > `MAX_SUPPORTED_SCHEMA_VERSION`, the process exits
with code 1 with a message directing the user to upgrade: `npm install -g wicked-bus`. No data
is modified.

---

## 11. Configuration Reference

**File location**: `<data-dir>/config.json`

Written by `wicked-bus init` with defaults. All fields are optional; missing fields use the default.

### Default `config.json`

```json
{
  "ttl_hours": 72,
  "dedup_ttl_hours": 24,
  "sweep_interval_minutes": 15,
  "archive_mode": false,
  "log_level": "warn",
  "db_path": null,
  "max_payload_bytes": 1048576
}
```

### Field Reference

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `ttl_hours` | integer | `72` | Event visibility TTL in hours. Events past `expires_at` are excluded from polls. Must be >= `dedup_ttl_hours`. |
| `dedup_ttl_hours` | integer | `24` | Idempotency key uniqueness window. Rows past `dedup_expires_at` are swept, freeing the UNIQUE slot. Must be <= `ttl_hours`. |
| `sweep_interval_minutes` | integer | `15` | Background sweep frequency. Set to `0` to disable (manual `wicked-bus cleanup` only). |
| `archive_mode` | boolean | `false` | If `true`, expired rows move to `events_archive` before deletion. If `false`, hard-deleted. |
| `log_level` | string | `"warn"` | Verbosity: `"debug"`, `"info"`, `"warn"`, `"error"`. |
| `db_path` | string\|null | `null` | Absolute path override for `bus.db`. If `null`, resolved to `<data-dir>/bus.db`. |
| `max_payload_bytes` | integer | `1048576` | Maximum serialized payload size in bytes (1 MB). Events exceeding this are rejected with WB-001. |

### Config Loading (`lib/config.js`)

```javascript
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDataDir } from './paths.js';

const DEFAULTS = {
  ttl_hours: 72,
  dedup_ttl_hours: 24,
  sweep_interval_minutes: 15,
  archive_mode: false,
  log_level: 'warn',
  db_path: null,
  max_payload_bytes: 1_048_576,
};

export function loadConfig(dataDir = null) {
  const dir = dataDir ?? resolveDataDir();
  const configPath = join(dir, 'config.json');
  let userConfig = {};
  if (existsSync(configPath)) {
    try {
      userConfig = JSON.parse(readFileSync(configPath, 'utf8'));
    } catch (_) {
      // Malformed config: ignore, use defaults
    }
  }
  const merged = { ...DEFAULTS, ...userConfig };
  // Validation
  if (merged.dedup_ttl_hours > merged.ttl_hours) {
    throw new Error('[wicked-bus] config error: dedup_ttl_hours must be <= ttl_hours');
  }
  return merged;
}
```

### Environment Override

| Variable | Effect |
|----------|--------|
| `WICKED_BUS_DATA_DIR` | Override the data directory entirely (highest priority; useful for CI) |
| `DEBUG=wicked-bus` | Enable debug-level logging for graceful degradation messages |

---

## 12. Cross-Platform Support

### Data Directory Resolution (`lib/paths.js`)

Resolution order:
1. `WICKED_BUS_DATA_DIR` environment variable (highest priority)
2. Platform-specific convention:

| Platform | Path |
|----------|------|
| macOS / Linux | `$HOME/.something-wicked/wicked-bus/` |
| Windows (APPDATA set) | `%APPDATA%\.something-wicked\wicked-bus\` |
| Windows (APPDATA unset) | `%USERPROFILE%\.something-wicked\wicked-bus\` |
| Git Bash / WSL | Uses `$HOME` → same as Linux |
| CI override | `WICKED_BUS_DATA_DIR=/tmp/test-bus` |

### Implementation

```javascript
import { platform } from 'node:os';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

const APP_DIR = '.something-wicked';
const BUS_DIR = 'wicked-bus';

export function resolveDataDir() {
  if (process.env.WICKED_BUS_DATA_DIR) return process.env.WICKED_BUS_DATA_DIR;

  let base;
  if (process.platform === 'win32') {
    const appdata = process.env.APPDATA;
    const userProfile = process.env.USERPROFILE;
    const winHome = process.env.HOME; // Git Bash sets HOME
    base = appdata ?? userProfile ?? winHome ?? process.cwd();
  } else {
    const home = process.env.HOME;
    if (!home) throw new Error('[wicked-bus] $HOME is not set; cannot resolve data directory');
    base = home;
  }

  const resolved = join(base, APP_DIR, BUS_DIR);
  debug(`[wicked-bus] data directory resolved to: ${resolved}`);
  return resolved;
}

export function ensureDataDir() {
  const dir = resolveDataDir();
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolveDbPath(config) {
  if (config?.db_path) return config.db_path;
  return join(ensureDataDir(), 'bus.db');
}
```

### CLI Binary (Cross-Platform)

- POSIX: shebang `#!/usr/bin/env node`; `chmod +x` in `postinstall.js`
- Windows: npm's bin wrapper generates a `.cmd` file that calls `node <script>` automatically
- Git Bash on Windows: the shebang path resolves correctly via `env`

---

## 13. Versioning and Migration

### Schema Version Table

The `schema_migrations` table records applied migrations as monotonically increasing integers.

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
    version     INTEGER PRIMARY KEY,
    applied_at  INTEGER NOT NULL,   -- Unix epoch ms
    description TEXT
);
```

The code constant `MAX_SUPPORTED_SCHEMA_VERSION` gates which DB versions are accepted. If the DB
version exceeds this constant, the process exits with code 1.

### Migration Execution Model

```javascript
const MIGRATIONS = [
  {
    version: 1,
    description: 'initial schema',
    up: (_db) => { /* seeded by schema.sql INSERT OR IGNORE */ },
  },
  // Future:
  // { version: 2, description: '...', up: (db) => { db.exec('ALTER TABLE ...'); } },
];

function applyMigrations(db) {
  const applied = new Set(
    db.prepare('SELECT version FROM schema_migrations').all().map(r => r.version)
  );
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    const txn = db.transaction(() => {
      migration.up(db);
      db.prepare(
        'INSERT INTO schema_migrations(version, applied_at, description) VALUES (?,?,?)'
      ).run(migration.version, Date.now(), migration.description);
    });
    txn();
  }
}
```

### Rules for Backward-Compatible Schema Evolution

1. **ADD COLUMN only**: SQLite supports `ALTER TABLE ... ADD COLUMN` for nullable or default-carrying
   columns. Never drop or rename columns in a minor version.
2. **New column must have a DEFAULT**: `ALTER TABLE events ADD COLUMN priority INTEGER DEFAULT 0`
   ensures existing rows are valid immediately.
3. **Increment `schema_migrations` version** and bump `MAX_SUPPORTED_SCHEMA_VERSION`.
4. **Code must handle NULL for new columns**: older DB rows return NULL for new columns; code must
   treat NULL as the default.

### Event Schema Versioning (`schema_version` field)

The `schema_version` field on each event describes the producer's payload schema (not the DB schema).

| Scenario | Behavior |
|----------|----------|
| `"1.0.0"` | Accepted; stored as-is |
| `"1.5.0"` (minor bump) | Accepted; forward-compatible (v1 subscriber may see unknown payload fields but must not fail) |
| `"2.0.0"` (major bump) | Rejected with WB-005 until bus is updated |
| absent | Defaulted to `"1.0.0"` |

**Forward-compatibility rule**: v1 subscribers must **ignore unknown payload fields**. Subscribers
must not fail on encountering extra keys in `payload` or `metadata`.

---

## 14. Known v1 Constraints

| Constraint | Detail | Planned Version |
|-----------|--------|----------------|
| Single-level wildcard only | `wicked.test.run.*` matches one level; `wicked.**` not supported | v2 |
| No ring-buffer on disk full | Disk full → reject-and-signal (WB-004); oldest events not auto-overwritten | v2 |
| Poll-based delivery only | No push, no WebSocket, no SSE; subscribers must poll | v2 |
| Single-host only | No multi-machine fan-out; no network transport | v2 |
| In-process sweep | TTL sweep runs inside CLI `subscribe` process; no background daemon | v2 |
| No authentication | Trust-on-same-host model; all co-installed plugins can read/write | v2+ |
| No UI/dashboard | CLI only; no event visualization UI | v2+ |
| Python binding is subprocess-only | wicked-garden and wicked-brain use `wicked-bus` CLI subprocess; no native Python SDK | v2 | <!-- historical -->

---

*Acceptance criteria cross-reference: this spec covers AC-1 through AC-31 (31 ACs). Key ACs by
section: schema (AC-2, AC-19–21), delivery (AC-7–12), CLI (AC-13–18, AC-31), integration
(AC-22–25, AC-29–30), failure modes (AC-26–27), cross-platform (AC-28).*
