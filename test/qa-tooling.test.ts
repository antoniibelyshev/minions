// QA sweep tooling (task-24): the coverage provider matches the installed vitest major (vitest refuses a mismatch).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
  devDependencies: Record<string, string>;
};
const major = (range: string) => /\d+/.exec(range)?.[0];

describe('QA sweep tooling', () => {
  it('pins @vitest/coverage-v8 to the vitest major, also in the lockfile', () => {
    const v8 = pkg.devDependencies['@vitest/coverage-v8'];
    expect(v8).toBeDefined();
    expect(major(v8!)).toBe(major(pkg.devDependencies.vitest!));
    const lock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8')) as { packages: Record<string, { version?: string }> };
    expect(lock.packages['node_modules/@vitest/coverage-v8']?.version).toBe(lock.packages['node_modules/vitest']?.version);
  });
});
