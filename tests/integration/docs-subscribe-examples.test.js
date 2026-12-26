/**
 * Each documented subscribe example receives the event its doc names (#114).
 *
 * Every `subscribe` and subscriber `register` command in the documents listed
 * below runs through the CLI against its own temporary store. The test then
 * emits the named event itself, and it must be delivered: a filter that matches
 * nothing is accepted in silence. It does not show that a producer emits the
 * event; check a name against the producer's source before you add it here.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTestDb } from '../helpers.js';
import { run } from '../cli/helpers.js';
import { emit, register } from '../../lib/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (doc) => readFileSync(join(ROOT, doc), 'utf8');

// Per doc, in order: the event each command is about, and the domain that stamps it.
const EXAMPLES = {
  'README.md': [
    ['wicked.myplugin.task.completed', 'my-plugin'],
  ],
  'USERS_GUIDE.md': [
    ['wicked.engine.stage.entered', 'engine'],
    ['wicked.engine.stage.completed', 'engine'],
    ['wicked.qe.gate.passed', 'qe'],
    ['wicked.qe.gate.failed', 'qe'],
    ['wicked.garden.archetype.advanced', 'wicked-garden'],
    ['wicked.garden.archetype.hard_gate_passed', 'wicked-garden'],
  ],
  'skills/wicked-bus/naming/SKILL.md': [
    ['wicked.crew.project.created', 'wicked-crew'],
    ['wicked.crew.project.created', 'wicked-crew'],
  ],
  'skills/wicked-bus/subscribe/SKILL.md': [
    ['wicked.crew.run.launched', 'wicked-core'],
    ['wicked.qe.gate.passed', 'qe'],
    ['wicked.garden.archetype.advanced', 'wicked-garden'],
    ['wicked.garden.archetype.completed', 'wicked-garden'],
    ['wicked.crew.run.launched', 'wicked-core'],
    ['wicked.crew.run.launched', 'wicked-core'],
  ],
  'reqs/INTEGRATION-GUIDE.md': [
    ['wicked.test.run.completed', 'wicked-testing'],
    ['wicked.test.run.completed', 'wicked-testing'],
    ['wicked.test.run.completed', 'wicked-testing'],
  ],
  'reqs/SPEC.md': [
    ['wicked.test.run.completed', 'wicked-testing'],
    ['wicked.test.run.completed', 'wicked-testing'],
    ['wicked.test.run.completed', 'wicked-testing'],
  ],
};

/** The fenced code blocks of one language. */
const blocks = (doc, lang) =>
  [...read(doc).matchAll(/^```(\w+)\r?\n([\s\S]*?)^```/gm)].filter((m) => m[1] === lang).map((m) => m[2]);

/** The wicked-bus commands of a doc's shell blocks, each as an argument list. */
function commands(doc) {
  return blocks(doc, 'bash')
    .flatMap((block) => block.replace(/\\\r?\n/g, ' ').split(/\r?\n/))
    .filter((line) => /^(npx )?wicked-bus /.test(line))
    .map((line) => [...line.replace(/^(npx )?wicked-bus /, '').matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)]
      .map((m) => m[1] ?? m[2] ?? m[3]))
    .map((args) => (args.includes('#') ? args.slice(0, args.indexOf('#')) : args));
}

// `--plugin <name>` marks a synopsis, not a command to run.
const subscriberCommands = (doc) => commands(doc).filter((args) =>
  (args[0] === 'subscribe' || (args[0] === 'register' && args.includes('subscriber')))
  && !args.some((arg) => arg.startsWith('<')));

const option = (args, name) => args[args.indexOf(name) + 1];

describe('documented subscribe examples', () => {
  let bus;

  beforeEach(async () => { bus = await createTestDb(); });
  afterEach(() => bus.cleanup());

  const send = ([event_type, domain]) => emit(bus.db, bus.config, { event_type, domain, payload: { runId: 'r1', status: 'passed' } });

  /** Drain a subscription once; returns the event types delivered. */
  function drain(args) {
    const result = run([...args, '--once'], { dataDir: bus.dir });
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line).event_type);
  }

  for (const [doc, events] of Object.entries(EXAMPLES)) {
    it(`${doc}: every example has its event here, and the doc names it`, () => {
      expect(subscriberCommands(doc)).toHaveLength(events.length);
      for (const [type] of events) expect(read(doc)).toContain(type);
    });

    events.forEach((event, i) => {
      it(`${doc} example ${i + 1} delivers ${event[0]}`, () => {
        const args = subscriberCommands(doc)[i];
        expect(args, 'the example exists').toBeDefined();
        const filter = option(args, '--filter');
        let subscribe = args;
        if (args[0] === 'register') {
          const result = run(args, { dataDir: bus.dir });
          expect(result.exitCode, result.stderr).toBe(0);
          subscribe = ['subscribe', '--plugin', option(args, '--plugin'), '--filter', filter];
        } else if (args.includes('--cursor-id')) {
          const { cursor_id } = register(bus.db, { plugin: option(args, '--plugin'), role: 'subscriber', filter, cursor_init: 'latest' });
          subscribe = args.with(args.indexOf('--cursor-id') + 1, cursor_id);
        } else {
          expect(drain(args)).toEqual([]); // a new subscription, at the latest event
        }
        send(event);
        expect(drain(subscribe)).toEqual([event[0]]);
      });
    });
  }

  it('README quick start: subscribe then emit delivers; an earlier emit needs --cursor-init oldest', () => {
    const [subscribe] = subscriberCommands('README.md');
    const emitArgs = commands('README.md').find((args) => args[0] === 'emit');
    const order = commands('README.md').map((args) => args[0]);
    expect(order.indexOf('subscribe')).toBeLessThan(order.indexOf('emit'));
    expect(drain(subscribe)).toEqual([]);
    expect(run(emitArgs, { dataDir: bus.dir }).exitCode).toBe(0);
    expect(drain(subscribe)).toEqual(['wicked.myplugin.task.completed']);

    const late = subscribe.with(subscribe.indexOf('--plugin') + 1, 'late-consumer');
    expect(drain(late)).toEqual([]);
    const fromStart = subscribe.with(subscribe.indexOf('--plugin') + 1, 'backfill-consumer');
    expect(drain([...fromStart, '--cursor-init', 'oldest'])).toEqual(['wicked.myplugin.task.completed']);
  });

  for (const doc of ['USERS_GUIDE.md', 'skills/wicked-bus/query/SKILL.md']) {
    it(`${doc}: the documented replay recovers a cursor behind the sweep (WB-003)`, () => {
      const { cursor_id } = register(bus.db, { plugin: 'p', role: 'subscriber', filter: 'wicked.qe.gate.*', cursor_init: 'oldest' });
      for (let i = 0; i < 4; i++) send(['wicked.qe.gate.passed', 'qe']);
      bus.db.prepare('DELETE FROM events WHERE event_id <= 2').run(); // swept
      const subscribe = ['subscribe', '--plugin', 'p', '--cursor-id', cursor_id, '--on-stale', 'fail'];
      const stale = run([...subscribe, '--once'], { dataDir: bus.dir });
      expect(stale.exitCode).toBe(3);
      const oldest = JSON.parse(stale.stderr).context.oldest_available_event_id;

      const replays = commands(doc).filter((args) => args[0] === 'replay' && args.includes('{oldest_available_event_id}'));
      expect(replays).toHaveLength(1);
      const args = replays[0].map((arg) => ({ '{your-cursor}': cursor_id, '{cursor_id}': cursor_id, '{oldest_available_event_id}': String(oldest) })[arg] ?? arg);
      const result = run(args, { dataDir: bus.dir });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(drain(subscribe)).toHaveLength(2); // both events that survived
    });
  }

  /** Run a JavaScript example; `until` ends one that loops. Resolves with its output. */
  function runScript(code, { onOutput = () => {}, until = null } = {}) {
    const file = join(bus.dir, 'example.mjs');
    writeFileSync(file, code.replaceAll("'wicked-bus'", `'${pathToFileURL(join(ROOT, 'lib', 'index.js')).href}'`));
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [file], { env: { ...process.env, WICKED_BUS_DATA_DIR: bus.dir } });
      let out = '';
      let err = '';
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.stdout.on('data', (chunk) => {
        out += chunk;
        onOutput(out);
        if (until && out.includes(until)) child.kill();
      });
      const timer = setTimeout(() => child.kill(), 10000);
      child.on('error', reject);
      child.on('close', () => { clearTimeout(timer); resolve({ out, err }); });
    });
  }

  const lastAcked = () => bus.db.prepare('SELECT MAX(last_event_id) AS id FROM cursors').get().id;
  const script = (doc, marker) => {
    const found = blocks(doc, 'javascript').filter((code) => code.includes(marker));
    expect(found, marker).toHaveLength(1);
    return found[0];
  };

  it('README JavaScript: the emitted event is polled and acknowledged', async () => {
    const { err } = await runScript(script('README.md', 'poll(db'));
    expect(err).toBe('');
    expect(lastAcked()).toBe(1);
  });

  it('subscribe skill JavaScript: the basic loop prints and acknowledges the event', async () => {
    send(['wicked.crew.run.launched', 'wicked-core']);
    const { out, err } = await runScript(script('skills/wicked-bus/subscribe/SKILL.md', 'register(db'));
    expect(err).toBe('');
    expect(out).toContain('wicked.crew.run.launched');
    expect(lastAcked()).toBe(1);
  });

  it('subscribe skill JavaScript: the fire-and-forget subscriber acknowledges the event', async () => {
    const { cursor_id } = register(bus.db, { plugin: 'p', role: 'subscriber', filter: 'wicked.garden.archetype.*', cursor_init: 'latest' });
    send(['wicked.garden.archetype.advanced', 'wicked-garden']);
    const code = script('skills/wicked-bus/subscribe/SKILL.md', 'async function checkBusEvents');
    await runScript(`const myCursorId = '${cursor_id}';\n${code}\nawait checkBusEvents();`);
    expect(lastAcked()).toBe(1);
  });

  it('integration guide JavaScript: the poll loop handles and acknowledges the event', async () => {
    const { cursor_id } = register(bus.db, { plugin: 'p', role: 'subscriber', filter: 'wicked.test.run.*', cursor_init: 'latest' });
    send(['wicked.test.run.completed', 'wicked-testing']);
    const code = script('reqs/INTEGRATION-GUIDE.md', 'async function processLoop').replace('c3d4e5f6-...', cursor_id);
    const { out } = await runScript(
      `const handleEvent = (e) => { setTimeout(() => console.log('handled', e.event_type), 100); };\n${code}\nprocessLoop();`,
      { until: 'handled wicked.test.run.completed' },
    );
    expect(out).toContain('handled wicked.test.run.completed');
    expect(lastAcked()).toBe(1);
  });

  it('integration guide JavaScript: Example C prints the event emitted after it registers', async () => {
    let sent = false;
    const { out } = await runScript(script('reqs/INTEGRATION-GUIDE.md', 'async function runLoop'), {
      onOutput: (text) => {
        if (!sent && text.includes('Registered')) { sent = true; send(['wicked.test.run.completed', 'wicked-testing']); }
      },
      until: 'run=r1 status=passed',
    });
    expect(out).toContain('[wicked.test.run.completed] run=r1 status=passed');
  });
});
