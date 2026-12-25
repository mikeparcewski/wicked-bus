/**
 * `--help` and `-h` win over every command: usage on stdout, exit 0, and
 * nothing opened or changed. HOME points into the temp dir too, so a command
 * that did run could never reach a real store.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { run } from './helpers.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const COMMANDS = [
  'init', 'emit', 'subscribe', 'status', 'replay', 'cleanup', 'register',
  'deregister', 'list', 'ack', 'dlq', 'daemon', 'ui',
];

describe('CLI: help', () => {
  let home;
  let opts;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'wb-cli-help-'));
    opts = {
      dataDir: join(home, 'bus'),
      env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude') },
    };
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function expectHelpOnly(args) {
    const result = run(args, opts);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
    const usage = JSON.parse(result.stdout);
    expect(usage.usage).toContain('wicked-bus');
    expect(readdirSync(home)).toEqual([]);
    return usage;
  }

  it('covers every command the usage lists', () => {
    expect(expectHelpOnly(['--help']).commands).toEqual(COMMANDS);
    expect(expectHelpOnly(['-h']).commands).toEqual(COMMANDS);
  });

  for (const command of COMMANDS) {
    it(`${command}: --help and -h print usage and touch nothing`, () => {
      expectHelpOnly([command, '--help']);
      expectHelpOnly([command, '-h']);
    });
  }

  it('wins after other flags, after a subcommand and before a stray word', () => {
    expectHelpOnly(['cleanup', '--db-path', join(home, 'x.db'), '--help']);
    expectHelpOnly(['cleanup', '--dry-run', '--help']);
    expectHelpOnly(['cleanup', '--archive', '--tiered', '-h']);
    expectHelpOnly(['subscribe', '--no-ack', '--once', '-h']);
    expectHelpOnly(['dlq', 'list', '--help']);
    expectHelpOnly(['daemon', 'start', '-h']);
    expectHelpOnly(['register', '--help', 'subscriber']);
    expectHelpOnly(['subscribe', '--plugin', 'p', '--help', 'x']);
  });

  it('in place of an option value: prints help, runs nothing and fails', () => {
    for (const args of [
      ['emit', '--type', 'wicked.a.b.done', '--domain', 'd', '--payload', '{}', '--subdomain', '-h'],
      ['emit', '--type', 'wicked.a.b.done', '--domain', 'd', '--payload', '{}', '--subdomain', '--help'],
      ['cleanup', '--db-path', '-h'],
      ['cleanup', '--retention-days', '--help', '--dry-run'],
      ['subscribe', '--plugin', '-h'],
    ]) {
      const result = run(args, opts);
      expect(result.exitCode, args.join(' ')).toBe(1);
      expect(JSON.parse(result.stdout).usage).toContain('wicked-bus');
      const err = JSON.parse(result.stderr);
      expect(err.error).toBe('WB-001');
      expect(err.message).toMatch(/needs a value/);
      expect(readdirSync(home)).toEqual([]);
    }
  });

  it('wicked-bus-install: --help and -h install nothing, and fail in place of a value', () => {
    for (const [args, status] of [
      [['--help'], 0], [['-h'], 0], [['--cli=claude', '-h'], 0], [['--cli', 'claude', '--help'], 0],
      [['--cli', '-h'], 1], [['--cli', '--help'], 1], [['--path', '-h'], 1], [['--path', '--help'], 1],
    ]) {
      const result = spawnSync('node', [join(ROOT, 'install.mjs'), ...args], {
        env: { ...process.env, ...opts.env }, encoding: 'utf8',
      });
      expect(result.status, args.join(' ')).toBe(status);
      expect(result.stdout).toContain('USAGE');
      if (status === 1) expect(result.stderr).toMatch(/needs a value/);
      else expect(result.stderr).toBe('');
      expect(readdirSync(home)).toEqual([]);
    }
  });
});
