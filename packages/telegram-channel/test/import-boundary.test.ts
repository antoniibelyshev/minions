// The package boundary (task-181): nothing under packages/telegram-channel/src imports the minions src/ tree, or any
// file outside the package, or a non-builtin module (the package has no dependencies).
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgSrc = join(pkgDir, 'src');

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sourceFiles(join(dir, e.name)) : /\.[cm]?[jt]s$/.test(e.name) ? [join(dir, e.name)] : []));

/** Module specifiers of static imports/exports (`from '...'`, `import '...'`) and dynamic `import('...')`. */
function specifiers(text: string): string[] {
  const out: string[] = [];
  for (const re of [/\bfrom\s*['"]([^'"]+)['"]/g, /\bimport\s*['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g]) {
    for (const m of text.matchAll(re)) out.push(m[1]!);
  }
  return out;
}

/** Why `spec` imported from `file` crosses the package boundary; null when it stays inside. */
function boundaryViolation(file: string, spec: string): string | null {
  if (spec.startsWith('node:')) return null;
  if (!spec.startsWith('.') && !spec.startsWith('/')) return `imports the module ${spec} (the package has no dependencies)`;
  const target = resolve(dirname(file), spec);
  const rel = relative(pkgSrc, target);
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('/')) {
    const repoSrc = join(pkgDir, '..', '..', 'src');
    const intoSrc = target === repoSrc || target.startsWith(repoSrc + sep);
    return intoSrc ? `imports ${spec}, which resolves into the minions src/ tree` : `imports ${spec}, outside packages/telegram-channel/src`;
  }
  return null;
}

describe('telegram-channel package boundary', () => {
  it('no file under packages/telegram-channel/src imports from the repo src/, outside the package, or a dependency', () => {
    const files = sourceFiles(pkgSrc);
    expect(files.length).toBeGreaterThan(5);
    const violations = files.flatMap((f) =>
      specifiers(readFileSync(f, 'utf8')).map((s) => boundaryViolation(f, s)).filter((v): v is string => v !== null).map((v) => `${relative(pkgDir, f)}: ${v}`));
    expect(violations).toEqual([]);
  });

  it('flags an import that resolves into the repo src/', () => {
    const file = join(pkgSrc, 'channel', 'server.ts');
    // Built, not literal: no package test file contains a relative path into the repo src/ (task-199).
    const up = (n: number) => '../'.repeat(n);
    expect(specifiers(`import { MinionsError } from '${up(4)}src/core/errors.js';\nconst m = await import('${up(4)}src/cli.js');`))
      .toEqual([`${up(4)}src/core/errors.js`, `${up(4)}src/cli.js`]);
    expect(boundaryViolation(file, `${up(4)}src/core/errors.js`)).toMatch(/minions src\/ tree/);
    expect(boundaryViolation(join(pkgSrc, 'bot-api.ts'), `${up(3)}src/core/output.js`)).toMatch(/minions src\/ tree/);
    expect(boundaryViolation(file, '../../test/x.js')).toMatch(/outside/);
    expect(boundaryViolation(file, 'zod')).toMatch(/no dependencies/);
    expect(boundaryViolation(file, '../util/errors.js')).toBeNull();
    expect(boundaryViolation(file, 'node:fs')).toBeNull();
  });
});
