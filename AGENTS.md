# wicked-bus

The [wicked-pact working agreement](https://github.com/mikeparcewski/wicked-pact/blob/main/agreement/PACT.md)
applies here. This file says what this repo is, and wins on any conflict with the agreement.

The local event bus of the wicked tools: one npm package (library, CLI and agent skills) over a
SQLite store. See Architecture below.

## Project Structure

The main files (not every module is listed):

```
wicked-bus/
  lib/               # Core library modules (ESM)
    schema.sql       # Full DDL (source of truth for tables)
    db.js            # SQLite connection, PRAGMAs, schema bootstrap
    emit.js          # Event emission with idempotency + TTL
    poll.js          # Cursor-based polling with filter matching
    sweep.js         # TTL sweep with optional archive
    register.js      # Provider/subscriber registration
    validate.js      # Event schema validation
    config.js        # Config loading, defaults, env overrides
    paths.js         # Cross-platform data directory resolution
    errors.js        # WBError class, error codes, exit codes
    index.js         # ESM public API re-exports
    index.cjs        # CJS shim
  commands/          # CLI command modules
    cli.js           # Entry point, arg parser, command router
    cmd-*.js         # One file per command
  skills/            # SKILL.md files installed into AI CLIs
    wicked-bus/      # Skill namespace
      init/          # Bus initialization and health check
      emit/          # Publishing events
      subscribe/     # Consuming events
      naming/        # Event naming conventions
      query/         # Querying and debugging
      status/        # Bus status
      update/        # Updating installed skills
  scripts/
    postinstall.js   # Auto-init data dir on npm install
  tests/
    unit/            # Per-module unit tests
    integration/     # Multi-module flow tests
    cli/             # CLI subprocess tests
    api/             # Export surface tests
    fixtures/        # Test data files
  install.mjs        # CLI installer (detects AI CLIs, copies skills)
  reqs/              # Requirement specs (reference only)
```

## Architecture

Single npm package with two interfaces:
1. **Library** — `import { emit, poll, ack } from 'wicked-bus'`. SQLite-backed, synchronous, no async needed.
2. **CLI** — `wicked-bus emit|subscribe|status|...`. Structured JSON to stdout, errors to stderr.
3. **Skills** — Markdown instruction files that teach AI agents how to use the bus.

All state lives in `~/.something-wicked/wicked-bus/bus.db` (SQLite, WAL mode). Override with `WICKED_BUS_DATA_DIR` env var.

## Development Rules

### Code Style
- Plain JavaScript (ESM). No TypeScript, no build step.
- `"type": "module"` in package.json. All `.js` files are ESM.
- Dependencies: `uuid` (runtime), `better-sqlite3` (peer). That's it. Every new dependency needs justification.
- Tests use `vitest`. Run: `npm test`

### Schema
- `lib/schema.sql` is the source of truth for all table definitions.
- Events table uses `domain` + `subdomain` columns (NOT `source_plugin`).
- Event type pattern: `wicked.<domain>.<noun>.<past-tense-verb>` (4 dot-separated segments, per `reqs/SPEC.md` — the v1 catalog). The 2nd segment is the producer's **short** name (`test`, `crew`, `interactive`).
- `domain` (column) is the publisher identity — the full package name (e.g. `wicked-crew`); its short form is the event_type's 2nd segment.
- `subdomain` is the functional area within the publisher (dot-separated, e.g., `crew.phase`).
- Where SPEC.md and DATA-DOMAIN.md conflict, **SPEC.md is authoritative for the event-type grammar (4-segment) and code structure**; DATA-DOMAIN.md is authoritative for the `domain`/`subdomain` **column semantics** (what each column holds), not the segment count.

### Error Handling
- Error codes are `WB-001` onward; `lib/errors.js` is the list.
- All errors are `WBError` instances with structured JSON output.
- CLI maps error codes to exit codes (WB-001 → exit 1, etc.).
- Never throw raw errors from public API — always wrap in WBError.

### CLI
- Raw `process.argv` parsing (no framework).
- Global flags: `--db-path`, `--json`, `--log-level`.
- All commands output JSON to stdout. Errors to stderr.
- CLI tests spawn the actual binary via `execFileSync` with `WICKED_BUS_DATA_DIR` isolation.

### Cross-Platform
- All code must work on macOS, Linux, and Windows.
- Use `node:path.join()` for all path construction.
- `paths.js` resolution order: `WICKED_BUS_DATA_DIR` env → platform-specific home dir.
- Tests that set `HOME` must also clear `APPDATA`/`USERPROFILE` on Windows.
- Skills must provide macOS/Linux + Windows alternatives when using shell commands.

### Skills
- Live in `skills/wicked-bus/{name}/SKILL.md`.
- YAML frontmatter with `description` field (used for skill discovery).
- Skills teach patterns and conventions — they do NOT hardcode other plugins' event catalogs.
- Domain is described as "any unique identifier" — not tied to npm package names.

### Testing
- `npm test` runs all tests.
- `npm run test:coverage` runs with v8 coverage.
- Coverage scoped to `lib/` only (CLI tested via subprocess, not instrumentable by v8).
- Thresholds: 90% statements, 80% branches, 95% functions, 90% lines.
- Tests use real SQLite (temp DB files in `os.tmpdir()`), never mocks.
- Each test creates its own temp dir via `WICKED_BUS_DATA_DIR` — fully isolated.

### Naming
- Package: `wicked-bus`
- CLI: `wicked-bus`
- Skills (installed identity): `wicked-bus-{operation}` (e.g., `wicked-bus-init`)
- Skill directories: `skills/wicked-bus/{operation}/`
- Installer: `wicked-bus-install` (npm bin)

## Key Design Decisions

- **domain + subdomain** over `source_plugin`: domain is publisher identity, subdomain is functional area. Decided because `source_plugin` is a bad construct — it conflates identity with a specific technology concept.
- **Producer-scoped event types**: the v1 catalog scopes each type to its producer (`wicked.test.project.created`, `wicked.crew.project.created`) — the domain short-name is the 2nd segment. Cross-producer "same noun" queries use a type glob (`wicked.*.project.created`) or the `@domain` column filter.
- **Retention vs dedup (FND-BUS-01, #101)**: `expires_at` (`ttl_hours`, 72h) is the event's lifetime — the only sweep key; `dedup_expires_at` (24h) is the idempotency window only (emit releases an expired key). Expired events an active cursor still owes follow `unacked_policy` (`retain` default / `archive` / `discard`) and every sweep reports them. Under `retain` the backlog is capped at `unacked_retention_days` (30 d): older owed rows are ARCHIVED (never discarded) with `reason: 'retention_cap'`. `poll()` has no expiry filter: presence is visibility.
- **WB-003 detection**: uses `MIN(event_id)` from ALL rows (no WHERE on expires_at). This catches the case where a cursor is behind swept events.
- **Fire-and-forget integration**: all integrations are non-blocking with hard timeouts (50ms Node.js, 100ms Python subprocess).

## Releasing

Releases are automated via GitHub Actions (`.github/workflows/release.yml`). **Never run `npm publish` locally** (except the initial package creation).

To release:
1. Commit and push changes to `main`
2. Tag and push: `git tag vX.Y.Z && git push --tags`

The pipeline:
- Tests on ubuntu, macos, windows
- Publishes to npm (with provenance)
- Publishes to GitHub Packages as `@mikeparcewski/wicked-bus`
- Creates a GitHub Release with auto-generated notes

The `package.json` version is set from the tag automatically.

## Data Directory

```
~/.something-wicked/wicked-bus/
  bus.db              # SQLite database (WAL mode)
  bus.db-wal          # WAL journal
  bus.db-shm          # Shared memory
  config.json         # Runtime configuration
```

Override location with `WICKED_BUS_DATA_DIR` env var.
