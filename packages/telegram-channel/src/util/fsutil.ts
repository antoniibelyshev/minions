// The file helpers the package uses, copied from minions (src/core/fsutil.ts) so the package imports nothing from src/.
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { ChannelError } from './errors.js';

export async function ensureDir(dir: string, mode?: number): Promise<void> {
  await mkdir(dir, { recursive: true, mode });
}

/** Writes via a temp file in the same directory, then renames over the target. */
export async function atomicWrite(path: string, data: string | Uint8Array, opts: { mode?: number } = {}): Promise<void> {
  const dir = dirname(path);
  await ensureDir(dir);
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, data, { mode: opts.mode ?? 0o644, flush: true });
    if (opts.mode !== undefined) await chmod(tmp, opts.mode); // umask may have narrowed it
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

export const writeJson = (path: string, data: unknown, opts?: { mode?: number }) =>
  atomicWrite(path, JSON.stringify(data, null, 2) + '\n', opts);

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

export interface FieldIssue { path: string; message: string }
/** A validator for readJsonIfExists: the issues of `raw` (empty = valid). */
export type Validate = (raw: unknown) => FieldIssue[];

/** INVALID_CONFIG listing every dotted path (the format of minions' invalidConfig). */
function invalidFile(issues: FieldIssue[], source: string): ChannelError {
  const lines = issues.map((i) => `  - ${i.path || '(root)'}: ${i.message}`).join('\n');
  return new ChannelError('INVALID_CONFIG', `Invalid configuration in ${source}:\n${lines}`, 'Fix the listed fields; unknown fields are rejected.', { issues });
}

/** Reads JSON; undefined when the file does not exist, INVALID_CONFIG on bad JSON or when `validate` reports issues. */
export async function readJsonIfExists<T = unknown>(path: string, validate?: Validate): Promise<T | undefined> {
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) {
    throw invalidFile([{ path: '', message: `not valid JSON (${(e as Error).message})` }], path);
  }
  const issues = validate?.(raw) ?? [];
  if (issues.length) throw invalidFile(issues, path);
  return raw as T;
}
