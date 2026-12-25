/** Every documented `wicked-bus subscribe` command must carry the required --plugin (#114). */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS = join(ROOT, 'skills', 'wicked-bus');
const DOCS = [
  join(ROOT, 'README.md'),
  join(ROOT, 'USERS_GUIDE.md'),
  ...readdirSync(SKILLS).map((d) => join(SKILLS, d, 'SKILL.md')),
];

describe('documented subscribe commands', () => {
  it('all pass --plugin', () => {
    const commands = DOCS.flatMap((f) => readFileSync(f, 'utf8').split('\n'))
      .filter((line) => /^(npx )?wicked-bus subscribe\b/.test(line));
    expect(commands.length).toBeGreaterThan(5);
    expect(commands.filter((line) => !line.includes('--plugin '))).toEqual([]);
  });
});
