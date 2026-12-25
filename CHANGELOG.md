# Changelog

## [Unreleased]

### Fixed
- **`--help` and `-h` print usage for every command and touch nothing** (#119). They used to run the
  command: `cleanup --help` ran a real cleanup. `wicked-bus --help` now exits 0, and
  `wicked-bus-install --help` no longer installs the skills. Where an option's value belongs
  (`emit ... --subdomain -h`), help is printed, nothing runs and the exit code is 1.

### Documentation
- **The `subscribe` examples are corrected** (#114). They carry the required `--plugin <name>`, their
  filters name the producer, and the JavaScript ones call the current API. Examples about garden, crew
  and QE name events found in the producers' source. The README subscribes before it emits, shows
  `--cursor-init oldest`, and says `init` creates the data directory when npm skips the postinstall.
- **The WB-003 recovery command uses `--from-event-id`**; the documented `--event-id` does not exist.

## [2.4.0] — 2026-10-10

### Changed
- **Retention is keyed on the event's lifetime, with an unacked policy** (FND-BUS-01, #101). The
  sweep keys on `expires_at`. An expired event that an active cursor still owes follows
  `unacked_policy`: `retain` (the default), `archive` or `discard`. The sweep reports what it did
  per cursor. The dedup window is now separate from retention, and `poll()` delivers any event that
  still exists.
- **The tiered archive is opt-in** (FND-BUS-02, #102), via `tiered_archive` or `cleanup --tiered`.

### Fixed
- **CAS GC honours DLQ and `events_archive` references** (FND-BUS-04, #104).

### Documentation
- **The commit/ack contract is documented** (FND-BUS-03, #103).

## [2.3.6] — 2026-09-29

### Fixed
- **The retention window a row actually gets is `dedup_ttl_hours` (24 h), and the prose now says so
  everywhere — plus the one place it told operators to do something that throws (#85).** The
  independent review of #82 read the 2.3.5 entry's "(72 h TTL, 15-min cadence)" as the window a
  cursor has before the sweep removes rows it never acked, and asked which timestamp the sweep keys
  on. It keys on `dedup_expires_at`, and that is the design, not a defect: `reqs/SPEC.md:847-854`
  and `reqs/DATA-DOMAIN.md:81-95` define the two-timer split, `lib/schema.sql:62` names "the 24h
  `dedup_expires_at` sweep", CLAUDE.md lists it under Key Design Decisions, and `lib/dlq.js:86-89`
  **depends** on the row being gone at 24 h so a replay's re-emission is not deduped against the
  original — sweeping on `expires_at` would hold the `idempotency_key` UNIQUE slot for 72 h and
  break that replay path. So the code is unchanged and the prose is corrected: `lib/config.d.ts`
  now says `ttl_hours` bounds VISIBILITY only and retains nothing longer, `dedup_ttl_hours` is the
  row's lifetime, and raising retention means raising both; both sweep queries
  (`lib/sweep.js`, `lib/sweep-v2.js`), `lib/sweep.d.ts`, the `lib/config.js` validation and the
  `lib/subscribe.js` WB-003 header name the key and why. **The operator-facing defect found on the
  way:** `USERS_GUIDE.md`'s remedy for "Events are disappearing" was `{"dedup_ttl_hours": 168}`
  alone, which `loadConfig()` REFUSES (`dedup_ttl_hours (168) must be <= ttl_hours (72)`) — it now
  raises both and names the error. The WB-003 `remediation` string gained the real window ("Rows
  live dedup_ttl_hours (24 h by default), not ttl_hours; to give a subscriber longer, raise both").
  `tests/unit/sweep-retention-key.test.js` pins the key from six directions, including the row
  between T+24 h and T+72 h that IS deleted, the short-`ttl_hours` row that is NOT, and the swept
  key a DLQ replay re-emits; pointing either sweep at `expires_at` fails four of them. The 2.3.5
  entry below is left as shipped — its parenthetical is superseded by this one.

## [2.3.5] — 2026-09-14

### Fixed
- **A subscriber that fell behind the TTL sweep no longer wedges forever on `WB-003` — the poll loop
  re-anchors it to the oldest surviving event and reports once (wicked-crew #445; FIX-IT-ALL L10-2).**
  `poll()` throws `WB-003 CURSOR_BEHIND_TTL_WINDOW` once a cursor's `last_event_id` sits below
  `MIN(event_id) - 1`; `subscribe()` re-polled the same position on every tick, so after one sweep
  (72 h TTL, 15-min cadence) every crew subscriber that had not acked past the swept rows logged the
  same error every 2 s and never received another event (the document "working" veil never
  resolved). `subscribe()` is the one place holding both the handle and the cursor, so it now
  recovers where `reanchorCursor()` (0 callers until now) always said to: on WB-003 the loop moves
  the durable cursor to `oldest_available_event_id - 1` — the OLDEST SURVIVING event, never the
  head, so at-least-once holds for everything the sweep left — and delivers `onError` the same
  WB-003 ONCE per subscriber per sweep with `context.reanchored_to`, `context.swept_past`
  (`[last_acked + 1, reanchored_to]`, the row range that is gone — how many of those rows matched
  the subscriber's filter is unknowable; a filtered subscriber that matched nothing lands here too,
  having lost nothing, because cursors advance only on ack) and `context.remediation`. Delivery
  resumes on the next tick; the following ticks are silent. A failing re-anchor write
  (`SQLITE_BUSY`) is reported to `onError` as its own error and retried on the next tick — it never
  escapes the loop as an unhandled rejection. **Behaviour change:** a WB-003 is now recovered
  in-loop rather than surfaced unchanged every tick; consumers that counted on the repeat see one
  line per subscriber per sweep (crew: 7 subscribers + 2 per interactive bridge). Fatal codes
  (`WB-014`) still take their branch first — unchanged. Pinned by
  `tests/unit/subscribe-wb003-reanchor.test.js`.

### Security
- **Bump `vitest` and `@vitest/coverage-v8` from 4.1.10 → 4.1.11 (#81).** Resolves
  GHSA-82fw-gwwq-j7x9 (path traversal / arbitrary file read via `@vitest/mocker` redirect
  mock, moderate, dev-only) and, as a transitive consequence, pulls `nanoid` from 3.3.16 →
  3.3.19, resolving GHSA-2v37-7h3g-55p8 (infinite loop on zero-size custom generator,
  high, dev-only). Neither advisory affects the published runtime (`uuid` is the only runtime
  ID-generation dependency; `nanoid`/`vitest` are dev-only and not included in the npm bundle).

## 2.3.4 — 2026-09-12

### Added
- **`WB-014 SUBSCRIBER_DB_UNUSABLE` — a subscriber names a dead connection instead of looping on the
  raw driver error (wicked-crew F-E2E-021).** When `subscribe()`'s poll fails with a SQLite result that
  means THIS handle's view of the database is gone for good — `SQLITE_CORRUPT`, `SQLITE_NOTADB`,
  `SQLITE_IOERR*` — the loop now delivers a `WBError('WB-014', 'SUBSCRIBER_DB_UNUSABLE')` to `onError`
  (context: `sqlite_code`, `sqlite_message`, `consecutive`, `plugin`, `subscription_id`, `cursor_id`,
  `db_path`, `remediation`) and exposes the state on the handle as `getHealth()` (`unusable`,
  `consecutive_unusable_polls`, `last_unusable_poll`); a later successful poll resets it. Other poll
  errors (WB-003, WB-006, `SQLITE_BUSY`, …) are passed through unchanged, and the poll cadence is
  unchanged — the point is that a consumer can tell "this connection is dead" from "this poll
  failed". The ONLY safe remediation, carried in the message and `context.remediation`: **exit this
  process WITHOUT closing its bus connections, then restart it.** Do not reopen in-process (a
  same-library reopen inherits the ghost WAL index and fails identically) and do not `close()` the
  affected connections — a graceful close of the LAST ghost connection takes the EXCLUSIVE lock,
  checkpoints the ghost WAL over pages other writers already advanced, and leaves `bus.db` failing
  `integrity_check` on disk (pinned by `tests/unit/subscribe-ghost-close-corrupts.test.js`; `process.exit`
  without close leaves the file intact). Observed in the wild: six crew subscribers logged
  `database disk image is malformed` every 2 s for hours after a second SQLite library in the same
  process let an external close unlink the WAL sidecars under them. WB-014 is delivered once per poll
  tick while the handle is unusable (the counter increments), so the consumer can rate-limit the relay.

## 2.3.3 — 2026-09-04

### Fixed
- **Interval config keys are coerced to finite numbers at `loadConfig` (#70, #71).** A hand-edited
  `config.json` string (`"abc"`, `"0"`, `""`, a boolean) passed the `< 0` validation while
  `BusConfig` types the keys as numbers — reaching consumers as NaN/string intervals (a 1ms
  `setInterval` tight-loop in the worst case). Both `sweep_interval_minutes` and
  `checkpoint_interval_minutes` now coerce before validation: numeric strings parse, a legitimate
  `0` stays `0` (disables the timer), everything else falls back to the key's documented default;
  negatives still throw. Consumer-side guards stay as defense in depth. Built and verified by
  governed run 77e281ed.

### Added
- **Periodic WAL checkpoint — bus.db-wal must not outgrow bus.db (perf #5).** Nothing
  TRUNCATE-checkpointed the bus database: emitters are short-lived, subscribers hold long-lived
  read cursors, and SQLite's passive auto-checkpoints keep deferring while those readers ride the
  WAL — observed as a `bus.db-wal` that essentially never merges. New `lib/checkpoint.js`:
  `runCheckpoint(db)` runs a busy-tolerant PASSIVE→TRUNCATE `wal_checkpoint` on the bus's own
  connection (busy_timeout zeroed for the attempt and restored, so a live reader defers the
  truncate immediately — it never blocks the event loop, never throws for that);
  `startCheckpoint(db, config)` is the sweep-shaped interval wrapper
  (`checkpoint_interval_minutes`, default 5, `0` disables; unref'd so it never holds the process
  open; cleared on every `cmd-subscribe` teardown path alongside the sweep). `openDb` additionally
  applies `PRAGMA wal_autocheckpoint=512` (≈2MB) as the backstop between ticks. Exported from the
  package entry (ESM + CJS types).

## v2.3.2 — 2026-08-11

### Added
- **Hand-authored TypeScript declarations for the public API.** Every symbol the
  package entry re-exports is now typed (`lib/*.d.ts` + `lib/index.d.cts` for the
  CJS shim): the event envelope (`EventInput` / `EventRow`, with the canonical
  4-segment grammar as a template-literal `WickedEventType`), cursor semantics
  (`poll`/`ack`/`reanchorCursor`), DLQ entry shape (`DeadLetterRow`), the managed
  and push-or-poll subscribers, causality, schema registry, tiered sweep,
  cross-tier query, and the `cas` namespace. `types` conditions wired into the
  `exports` map; strict downstream consumers (`tsc --noEmit`, nodenext) go
  TS7016 → clean. A consumer-shaped typecheck fixture
  (`test/types/consumer.mts`) gates CI and release so declarations cannot
  silently drift from the runtime surface.

## v2.3.0 — 2026-07-12

### Added
- **Subscribe self-recovers from a TTL-swept cursor (WB-003).** A long-lived
  `subscribe` (drain or streaming) whose cursor falls behind the sweep window now
  re-anchors to the oldest surviving event and resumes delivery instead of dying
  silently. `--on-stale <recover|fail>` (default `recover`) governs it; a one-line
  WB-003 diagnostic goes to stderr. New `reanchorCursor()` export.
- **`deregister --plugin <name>` (+ `--role`).** Reset every active subscription
  and cursor for a plugin without first looking up a subscription id. New
  `deregisterByPlugin()` export.

### Changed
- **Event-type grammar docs aligned to 4 segments** (`wicked.<domain>.<noun>.<verb>`,
  per `reqs/SPEC.md`). The naming/subscribe/query skills, dev guide, DATA-DOMAIN,
  INTEGRATION-GUIDE, and USERS_GUIDE now match the v1 catalog.

### Fixed
- Input validation on `reanchorCursor` / `deregisterByPlugin` / `--on-stale` /
  `--role`; drain-mode DB handle released via `try/finally`.

## v2.0.0 — 2026-04-28

**The local-first nervous system for AI agent meshes.**

v2.0 repositions wicked-bus from "small local message bus" to a layered local-first
coordination fabric, with every layer optional and removable. The v1 API contract
is preserved unchanged — every v1 caller continues to work.

### Highlights

- **Tiered storage.** Live SQLite + monthly warm buckets at
  `archive/bus-YYYY-MM[suffix].db` with auto-split at 10 GB.
- **Cross-tier resolution invariant.** Sweep is `INSERT-warm → COMMIT → DELETE-live`.
  The new `pollResolve()` warm-spill resolver dedupes by `event_id` (live copy
  wins) so subscribers transparently see events across the boundary with no
  silent gaps and no spurious `WB-003`.
- **Sweep with backpressure.** 5K-row batches, `PRAGMA wal_checkpoint(PASSIVE)`
  with one-shot RESTART escalation per batch, advisory bucket-lock coordination.
- **Optional push delivery daemon.** Unix-socket / named-pipe IPC with
  inline-payload threshold, per-subscriber bounded send queue, oldest-first drop
  policy, sustained-high-watermark `degrade` frame, spawn-lock thundering-herd
  protection. `subscribePushOrPoll()` composes probe + connect + transparent
  poll fall-back with catch-up drain on entering push mode.
- **Operator binaries.** `wicked-bus daemon start [--detached] | stop | status`
  and `wicked-bus ui [--detached] [--host] [--port] [--rotate-token]`.
- **Content-addressable store.** `bus.cas.put / get / exists / stats / gc` with
  offline-bucket-safe GC (aborts with `WB-010` on unreadable warm bucket;
  `--allow-missing-buckets` opt-in for operator-acknowledged absences).
- **Schema registry.** `.wicked-events/<event_type>.json` with three modes:
  `warn` (default), `cas-auto` (offload oversize payloads to CAS, rewrite to
  `{"$cas":"<sha>"}`), `strict` (throw `WB-008`). Embedded JSON Schema
  validator subset (type, required, properties, additionalProperties:false,
  enum, length/range, items).
- **Causality.** `withContext({ correlation_id, session_id, parent_event_id,
  producer_id }, fn)` over `AsyncLocalStorage` with cross-process env-var
  propagation (`WICKED_BUS_*`). Successive emits chain via `parent_event_id`.
- **Read-only embedded UI.** `127.0.0.1` default, `O_CREAT|O_EXCL` mode-0600
  bearer-token auth, Origin-restricted, GET/HEAD only. Endpoints: `/healthz`,
  `/api/info`, `/api/events`, `/api/trace/:correlation_id`, `/api/cas/stats`,
  `/api/buckets`.

### New error codes

`WB-007 LARGE_SCAN_REJECTED`, `WB-008 PAYLOAD_TOO_LARGE`, `WB-009 SCHEMA_MISMATCH`,
`WB-010 CAS_GC_INCOMPLETE_BUCKET_SET`, `WB-011 UI_TOKEN_PERMISSION_MISMATCH`,
`WB-012 LIVE_TIER_BLOAT_WARNING`, `WB-013 SPILL_BUCKET_UNAVAILABLE`.
v1 codes (`WB-001` through `WB-006`) unchanged.

### Schema migration

Additive only — `schema_migrations` row 3 lands seven nullable columns on
`events` (`parent_event_id`, `session_id`, `correlation_id`, `producer_id`,
`origin_node_id`, `registry_schema_version`, `payload_cas_sha`), two on
`cursors` (`push_socket_addr`, `lag_estimate`), and the new `schemas` table.
v1 binaries continue to read/write existing rows; new columns are invisible
to them.

### Behavioral changes

- `lib/db.js` no longer calls `process.exit(1)` on schema-version mismatch.
  Throws `WB-005 SCHEMA_VERSION_UNSUPPORTED` instead. CLI handler converts to
  JSON+exit; library callers can now catch it.

### Library footprint

`uuid` (runtime) + `better-sqlite3` (peer). No new required dependencies.
The optional daemon, UI, and CAS layers are zero-dep.

### Tests

378 tests across 50 files. Includes the §14.1 fault-injection matrix
(empty-live, cross-tier boundary, crash-window dedup, cursor in warm,
WB-003 trigger, multi-bucket order, concurrent poll+sweep, locked-bucket
WB-013, ATTACH ceiling) and §14.3 CLI-level integration tests (cas-auto
offload through `wicked-bus emit`, cross-process causality propagation
through `child_process.spawn`).

### Design history

Three rounds of multi-model council review (round 1 5-0 fix-or-reject,
round 2 6-0 CONDITIONAL, round 3 3-1 CONDITIONAL/1 APPROVE) produced the
ratified design at `DESIGN-v2.md`. Round 4 was an implementation-vs-design
audit that surfaced and fixed one defect (`process.exit` in library code).

### Deferred

`v2.1` — federation (s3/ssh/git transports), cold-tier parquet export,
reactive triggers. `v2.2` — sagas, mesh contracts, static `contracts check`.

---

## v1.1.1 — prior

See git history for v1.x release notes.

[Unreleased]: https://github.com/mikeparcewski/wicked-bus/compare/v2.3.6...HEAD
[2.4.0]: https://github.com/mikeparcewski/wicked-bus/compare/v2.3.6...v2.4.0
[2.3.6]: https://github.com/mikeparcewski/wicked-bus/compare/v2.3.5...v2.3.6
[2.3.5]: https://github.com/mikeparcewski/wicked-bus/compare/v2.3.4...v2.3.5
