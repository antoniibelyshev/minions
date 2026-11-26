// task-195: credential-shaped text is masked before it is written to the backlog (notes, create, update), with the
// same rules as the /observe scrub (src/core/redact.ts), and `backlog show` masks with those rules too.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { scrubCredentials } from '../../src/core/redact.js';
import { scrub } from '../../src/runtime/observation.js';
import { defaults } from '../helpers.js';
import { MemoryBacklog, runCli } from './harness.js';

vi.mock('../../src/backlog/factory.js', async (orig) => (await import('./harness.js')).mockFactory(await orig()));

const GH = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
const TG = `123456789:AAH${'x9Y8z7W6v5'.repeat(3)}`;
const PW = 'password=hunter2secret';
const SECRETS = [GH, TG, 'hunter2secret'];

let state: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['MINIONS_RUNTIME', 'MINIONS_STATE_DIR', 'MINIONS_CONFIG'] as const;
beforeAll(() => {
  state = mkdtempSync(join(tmpdir(), 'minions-redactcli-'));
  for (const k of ENV) saved[k] = process.env[k];
  const config = join(state, 'config.json');
  writeFileSync(config, JSON.stringify(defaults()));
  Object.assign(process.env, { MINIONS_RUNTIME: 'container', MINIONS_STATE_DIR: state, MINIONS_CONFIG: config });
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(state, { recursive: true, force: true });
});

const data = <T>(out: string) => (JSON.parse(out) as { data: T }).data;
const create = async (key: string, extra: string[] = []) => {
  const c = await runCli(['backlog', 'create', '--title', 'T', '--key', key, ...extra]);
  expect(c.code, c.out).toBe(0);
  return data<{ task: { id: string; version: string }; redacted?: boolean }>(c.out);
};

describe('scrubCredentials (shared rules)', () => {
  it('masks GitHub tokens, Telegram bot tokens and password= pairs', () => {
    const r = scrubCredentials(`gh ${GH} tg ${TG} ${PW}`);
    for (const s of SECRETS) expect(r.text).not.toContain(s);
    expect(r.text).toBe('gh gh*_[REDACTED] tg [REDACTED_BOT_TOKEN] password=[REDACTED]');
    expect(r.redactions).toBe(3);
  });

  it('leaves ordinary text alone: ids, SHAs, URLs without userinfo, prose', () => {
    const plain = [
      'task-195 and TASK-57.1 depend on lease-73bd914ef191',
      'merged 4650b304fc931c00ef085113b05c9066a4080905 into main',
      'see https://github.com/org/repo/pull/12?tab=files#diff and http://localhost:8080/path',
      'the token total is 1.2M; tokens: 1.2M used today; password reset flow is out of scope',
      'run 12:30 build 2026-11-27T10:00:00Z',
    ];
    for (const p of plain) expect(scrubCredentials(p), p).toEqual({ text: p, redactions: 0 });
  });

  it('is the same scrub the /observe bundle uses', () => {
    const t = `gh ${GH} tg ${TG} ${PW}`;
    expect(scrub(t, '/nonexistent-home')).toBe(scrubCredentials(t).text);
  });
});

describe('backlog write paths redact before writing (in-memory backlog)', () => {
  it('note: the stored text has none of the three shapes, and the response says redacted', async () => {
    const { task } = await create('redact-note');
    const add = vi.spyOn(MemoryBacklog.prototype, 'addNote');
    const r = await runCli(['backlog', 'note', task.id, '--text', `gh ${GH} tg ${TG} ${PW}`]);
    expect(r.code, r.out).toBe(0);
    expect(data(r.out)).toEqual({ id: task.id, noted: true, redacted: true });
    const written = add.mock.calls[0]![1];
    for (const s of SECRETS) expect(written).not.toContain(s);
    expect(written).toBe('gh gh*_[REDACTED] tg [REDACTED_BOT_TOKEN] password=[REDACTED]');
  });

  it('note: ordinary text is written unchanged and the response has no redacted field', async () => {
    const { task } = await create('redact-note-plain');
    const add = vi.spyOn(MemoryBacklog.prototype, 'addNote');
    const text = 'wip at 4650b304fc931c00ef085113b05c9066a4080905, see https://example.com/a/b for task-195';
    const r = await runCli(['backlog', 'note', task.id, '--text', text]);
    expect(data(r.out)).toEqual({ id: task.id, noted: true });
    expect(add.mock.calls[0]![1]).toBe(text);
  });

  it('create and update: title, description and criteria are redacted before writing', async () => {
    const createSpy = vi.spyOn(MemoryBacklog.prototype, 'createTask');
    const c = await create('redact-create', ['--description', `desc ${PW}`, '--ac', `uses ${GH}`, '--ac', 'plain criterion']);
    expect(c.redacted).toBe(true);
    const input = createSpy.mock.calls[0]![0];
    expect(input.description).toBe('desc password=[REDACTED]');
    expect(input.acceptanceCriteria).toEqual(['uses gh*_[REDACTED]', 'plain criterion']);
    expect(input.title).toBe('T');

    const file = join(state, 'desc.md');
    writeFileSync(file, `bot ${TG}`);
    const upd = vi.spyOn(MemoryBacklog.prototype, 'updateTask');
    const u = await runCli(['backlog', 'update', c.task.id, '--expected-version', c.task.version, '--description-file', file]);
    expect(u.code, u.out).toBe(0);
    expect(data<{ redacted?: boolean; id: string }>(u.out)).toMatchObject({ id: c.task.id, redacted: true });
    expect(upd.mock.calls[0]![2].description).toBe('bot [REDACTED_BOT_TOKEN]');

    const plain = await create('redact-create-plain', ['--description', 'nothing secret']);
    expect(plain).not.toHaveProperty('redacted');
  });

  it('backlog show masks password=<value> pairs like the /observe scrub (also in text stored before task-195)', async () => {
    const { task } = await create('redact-show');
    const mem = [...MemoryBacklog.byRoot.values()].at(-1)!;
    await mem.addNote(task.id, `legacy ${PW} and ${GH}`); // bypasses the CLI: an old raw note
    const shown = data<{ notes: string }>((await runCli(['backlog', 'show', task.id])).out);
    expect(shown.notes).toBe(scrub(`legacy ${PW} and ${GH}`, '/nonexistent-home'));
    expect(shown.notes).toBe('legacy password=[REDACTED] and gh*_[REDACTED]');
  });
});
