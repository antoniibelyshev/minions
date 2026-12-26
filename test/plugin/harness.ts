// Shared by the tests of the generated plugin: temp dirs removed after the file, and a generated plugin to read from.
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll } from 'vitest';
import { validateConfig } from '../../src/config/resolve.js';
import type { MinionsConfig } from '../../src/config/schema.js';
import type { MinionsError } from '../../src/core/errors.js';
import { generatePlugin, type GenerateOptions } from '../../src/plugin/generate.js';
import { defaults } from '../helpers.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
export const tmp = (prefix = 'minions-plugin-') => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };

/** Generates the plugin of `cfg`; `rel` are its files, `read` and `hash` take one of them. */
export async function gen(cfg: MinionsConfig = defaults(), opts?: GenerateOptions) {
  const out = tmp();
  const files = (await generatePlugin(cfg, out, opts)).map((f) => ({ ...f, rel: relative(out, f.path).split('\\').join('/') }));
  return {
    out, files, rel: files.map((f) => f.rel),
    read: (rel: string) => readFile(join(out, rel), 'utf8'),
    hash: (rel: string) => files.find((f) => f.rel === rel)?.sha256,
  };
}

export const withRoles = (roles: Record<string, unknown>): MinionsConfig => validateConfig({ ...defaults(), roles }, 'test');

export async function failure(p: Promise<unknown>): Promise<MinionsError> {
  try { await p; } catch (e) { return e as MinionsError; }
  throw new Error('expected a failure');
}
