// Generates the plugin into temp dirs for the guidance and role tests of one file; the dirs are removed after it.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { generatePlugin, type GenerateOptions } from '../../src/plugin/generate.js';
import { defaults } from '../helpers.js';

/** Call at the top level of a test file. `tmp` is a dir of its own; `gen` renders a config, `reader` gives only its files' text. */
export function pluginRenderer() {
  const dirs: string[] = [];
  const tmp = async () => { const d = await mkdtemp(join(tmpdir(), 'minions-plugin-')); dirs.push(d); return d; };
  afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });
  const gen = async (cfg: MinionsConfig = defaults(), opts?: GenerateOptions) => {
    const out = await tmp();
    const files = await generatePlugin(cfg, out, opts);
    const name = (path: string) => relative(out, path).split('\\').join('/');
    return {
      out, files, rel: files.map((f) => name(f.path)), read: (rel: string) => readFile(join(out, rel), 'utf8'),
      hash: (rel: string) => files.find((f) => name(f.path) === rel)?.sha256,
    };
  };
  return { tmp, gen, reader: async (cfg?: MinionsConfig) => (await gen(cfg)).read };
}
