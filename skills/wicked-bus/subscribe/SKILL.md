---
name: subscribe
description: Subscribe to wicked-bus events. Use when consuming events from the bus, setting up event listeners, polling for new events, or integrating as a subscriber. Covers registration, polling, acknowledgment, and filter patterns.
---

# wicked-bus subscribe

Guide for consuming events from the wicked-bus.

## When to use

- User wants to listen for events
- User asks "how do I subscribe to the bus" or "how do I consume events"
- Setting up a new subscriber integration
- User needs help with filter patterns

## Prerequisites

Check that wicked-bus is initialized. If not, trigger `wicked-bus-init`.

## CLI Usage (quickest way to start)

### Subscribe to events (streaming)

```bash
# Runs requested over the bus (wicked.crew.run.requested) and their launches
# (wicked.crew.run.launched). Runs started any other way are not announced here.
npx wicked-bus subscribe --plugin my-consumer --filter 'wicked.crew.run.*'

# Every QE gate event stamped with the qe domain, e.g. wicked.qe.gate.passed
npx wicked-bus subscribe --plugin my-consumer --filter 'wicked.qe.gate.*@qe'

# Everything from a domain, e.g. wicked.garden.archetype.advanced from wicked-garden
npx wicked-bus subscribe --plugin my-consumer --filter '*@wicked-garden'

# Without auto-acknowledgment, e.g. wicked.garden.archetype.completed
npx wicked-bus subscribe --plugin my-consumer --filter 'wicked.garden.archetype.*' --no-ack
```

Output is NDJSON — one JSON object per line per event.

The producer is the second segment, so a filter must name it: `wicked.run.*` matches no
`wicked.<domain>.<noun>.<verb>` event.
A new subscription starts at the latest event. Add `--cursor-init oldest` the first time to read
what is already in the bus as well.

`subscribe` acknowledges each event once it is printed, so a restart skips printed events you had not
processed. With `--no-ack`, acknowledge them yourself (below); until then they are printed again.

### Register then poll manually

```bash
# Register as subscriber; prints the cursor_id. Each register adds a new cursor.
npx wicked-bus register \
  --role subscriber \
  --plugin my-consumer \
  --filter 'wicked.crew.run.*' \
  --cursor-init latest

# Poll with that cursor
npx wicked-bus subscribe --plugin my-consumer --filter 'wicked.crew.run.*' \
  --cursor-id {cursor_id} --no-ack

# Manual ack
npx wicked-bus ack --cursor-id {cursor_id} --last-event-id {event_id}
```

## Programmatic Usage (Node.js)

### Basic poll loop

```javascript
import { poll, ack, register, loadConfig, openDb } from 'wicked-bus';

const db = openDb(loadConfig());

// Register once and keep the cursor id: each call adds a new subscription.
const sub = register(db, {
  plugin: 'my-consumer',
  role: 'subscriber',
  filter: 'wicked.crew.run.*', // e.g. wicked.crew.run.launched
  cursor_init: 'oldest', // 'latest' skips the events already in the bus
});

// Poll for new events
const events = poll(db, sub.cursor_id, { batchSize: 10 });

for (const event of events) {
  console.log(event.event_type, event.payload);
  // Process the event...
}

// Acknowledge (advances the cursor)
if (events.length > 0) {
  ack(db, sub.cursor_id, events.at(-1).event_id);
}

db.close();
```

### Fire-and-forget subscriber (for integrations)

Plugins that react to bus events but should never block:

```javascript
async function checkBusEvents() {
  try {
    const { poll, ack, loadConfig, openDb } = await import('wicked-bus');
    const db = openDb(loadConfig());

    // The cursor carries its filter, set when it was registered,
    // e.g. 'wicked.garden.archetype.*' for wicked.garden.archetype.advanced
    const events = poll(db, myCursorId, { batchSize: 50 });

    for (const event of events) {
      // React to the event (non-blocking)
    }

    if (events.length > 0) {
      ack(db, myCursorId, events.at(-1).event_id);
    }

    db.close();
  } catch (_) {
    // Bus unavailable — degrade gracefully
  }
}
```

## Filter Patterns

| Pattern | Matches |
|---------|---------|
| `wicked.test.run.completed` | Exact match only |
| `wicked.test.run.*` | `wicked.test.run.<one-segment>` — single-level wildcard |
| `wicked.test.run.**` | `wicked.test.run.<one-or-more-segments>` — multi-level wildcard |
| `wicked.**` | Everything under `wicked.` (every `wicked.<domain>.<noun>.<verb>` event) |
| `*@wicked-garden` | All events from the `wicked-garden` domain |
| `wicked.qe.gate.*@qe` | Gate events (single-level) from the `qe` domain only |

### Filter rules

1. `*` matches exactly one segment (single-level wildcard)
2. `**` matches one or more segments (multi-level wildcard). Event types are
   `wicked.<domain>.<noun>.<verb>` (4 segments), so to subscribe to "everything under
   `wicked`" use `wicked.**`, not `wicked.*` (which would match nothing).
3. A trailing `**` requires at least one segment after the prefix.
4. `@domain` suffix scopes by the `domain` column
5. Wildcards and `@domain` can combine: `wicked.test.run.*@my-plugin` or `wicked.test.run.**@my-plugin`
6. `*` alone (catch-all) is valid but noisy

## Delivery Semantics

- **At-least-once**: unacked events are re-delivered on next poll
- **Cursor-based**: each subscriber has its own cursor position
- **Batch polling**: use `batchSize` (CLI: `--batch-size`) to control how many events per poll
- **Expiry**: an expired event is still delivered until the TTL sweep removes it
- **WB-003 warning**: if your cursor is behind the oldest event, you may have missed events

## Error Handling

| Error | Code | Meaning |
|-------|------|---------|
| WB-003 | CURSOR_BEHIND | Cursor is behind oldest available event — events may have been missed |
| WB-006 | CURSOR_NOT_FOUND | Cursor ID doesn't exist or was deregistered |
