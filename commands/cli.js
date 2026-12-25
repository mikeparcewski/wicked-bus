#!/usr/bin/env node

/**
 * wicked-bus CLI entry point.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WBError, EXIT_CODES } from '../lib/errors.js';

// Resolve the package version from package.json (single source of truth).
function readVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch (_e) {
    return '0.0.0';
  }
}

// Argument parser. Returns flags + positional args (anything that isn't --flag
// or its value). Positional args are needed for subcommands like `dlq list`.
function parseArgs(argv) {
  const args = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = argv[++i];
      }
    } else {
      positional.push(argv[i]);
    }
  }
  args._positional = positional;
  return args;
}

// The options that stand alone. Any other option takes a value, so a new option
// missing from this list makes a misplaced `-h` fail instead of pass unnoticed.
const SWITCHES = new Set([
  '--json', '--force', '--dry-run', '--archive', '--tiered', '--once', '--drain',
  '--no-ack', '--include-deregistered', '--detach', '--detached', '--rotate-token',
]);

const isHelp = (arg) => arg === '--help' || arg === '-h';

function takesValue(arg) {
  return arg !== undefined && arg.startsWith('--') && !isHelp(arg) && !SWITCHES.has(arg);
}

function printUsage() {
  const usage = {
    usage: 'wicked-bus <command> [options]',
    commands: [
      'init', 'emit', 'subscribe', 'status', 'replay',
      'cleanup', 'register', 'deregister', 'list', 'ack',
      'dlq', 'daemon', 'ui',
    ],
    global_flags: ['-h, --help', '--db-path <path>', '--json', '--log-level <level>'],
  };
  process.stdout.write(JSON.stringify(usage, null, 2) + '\n');
}

function handleError(err) {
  if (err instanceof WBError) {
    process.stderr.write(JSON.stringify(err.toJSON()) + '\n');
    process.exit(EXIT_CODES[err.error] || 1);
  }
  process.stderr.write(JSON.stringify({
    error: 'UNKNOWN',
    code: 'INTERNAL_ERROR',
    message: err.message,
  }) + '\n');
  process.exit(1);
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];

  // `--version` / `-v` prints the package version and exits 0. Handled before
  // command dispatch so health probes (e.g. wicked-loom's doctor) get a clean
  // version string instead of the usage/help JSON.
  if (command === '--version' || command === '-v') {
    process.stdout.write(readVersion() + '\n');
    process.exit(0);
  }

  // Help wins over the command, wherever it appears, and is answered here so
  // that no command opens or changes the store first.
  if (argv.some(isHelp)) {
    if (command === 'subscribe') {
      const { printSubscribeUsage } = await import('./cmd-subscribe.js');
      printSubscribeUsage();
    } else {
      printUsage();
    }
    // Where an option's value belongs, the caller may have meant a command to
    // run (`emit ... --subdomain -h`): say it did not, and fail.
    const at = argv.findIndex((arg, i) => isHelp(arg) && takesValue(argv[i - 1]));
    if (at !== -1) {
      const err = new WBError('WB-001', 'INVALID_EVENT_SCHEMA', {
        message: `${argv[at - 1]} needs a value, got ${argv[at]}: printed help, ran nothing`,
        reason: 'help in place of an option value',
      });
      process.stderr.write(JSON.stringify(err.toJSON()) + '\n');
      process.exitCode = EXIT_CODES['WB-001'];
    }
    return;
  }

  const flagArgv = argv.slice(1);
  const args = parseArgs(flagArgv);

  // Extract global flags
  const globals = {
    db_path: args['db-path'] || null,
    json: args.json !== false,
    log_level: args['log-level'] || null,
  };

  // Remove global flags from args
  delete args['db-path'];
  delete args.json;
  delete args['log-level'];

  try {
    switch (command) {
      case 'init': {
        const { cmdInit } = await import('./cmd-init.js');
        await cmdInit(args, globals);
        break;
      }
      case 'emit': {
        const { cmdEmit } = await import('./cmd-emit.js');
        await cmdEmit(args, globals);
        break;
      }
      case 'subscribe': {
        const { cmdSubscribe } = await import('./cmd-subscribe.js');
        await cmdSubscribe(args, globals);
        break;
      }
      case 'status': {
        const { cmdStatus } = await import('./cmd-status.js');
        await cmdStatus(args, globals);
        break;
      }
      case 'replay': {
        const { cmdReplay } = await import('./cmd-replay.js');
        await cmdReplay(args, globals);
        break;
      }
      case 'cleanup': {
        const { cmdCleanup } = await import('./cmd-cleanup.js');
        await cmdCleanup(args, globals);
        break;
      }
      case 'register': {
        const { cmdRegister } = await import('./cmd-register.js');
        await cmdRegister(args, globals);
        break;
      }
      case 'deregister': {
        const { cmdDeregister } = await import('./cmd-deregister.js');
        await cmdDeregister(args, globals);
        break;
      }
      case 'list': {
        const { cmdList } = await import('./cmd-list.js');
        await cmdList(args, globals);
        break;
      }
      case 'ack': {
        const { cmdAck } = await import('./cmd-ack.js');
        await cmdAck(args, globals);
        break;
      }
      case 'dlq': {
        const { cmdDlq } = await import('./cmd-dlq.js');
        await cmdDlq(args, globals, args._positional || []);
        break;
      }
      case 'daemon': {
        const { cmdDaemon } = await import('./cmd-daemon.js');
        await cmdDaemon(args, globals, args._positional || []);
        break;
      }
      case 'ui': {
        const { cmdUi } = await import('./cmd-ui.js');
        await cmdUi(args, globals);
        break;
      }
      default:
        printUsage();
        process.exit(command ? 1 : 0);
    }
  } catch (err) {
    handleError(err);
  }
}

main();
