// task-14.5 (agent-runtimes D10, child task 8): the Claude-subagent PreToolUse(Bash) hook denies
// `minions work run|claim|release` when agent_id is set; the coordinator is allowed; the hook fails closed.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { coordinatorOnlyWorkCommand, preBashHook, preFileHook, PRE_BASH_HOOK_COMMAND, PRE_FILE_READ_HOOK_COMMAND, runHook } from '../../src/runtime/hooks.js';
import { stateGuard } from '../../src/runtime/state-guard.js';
import { scanShell } from '../../src/runtime/shell-scan.js';

const template = JSON.parse(readFileSync(new URL('../../templates/plugin/hooks/hooks.json', import.meta.url), 'utf8')) as {
  hooks: { PreToolUse: { matcher: string; hooks: { command: string; timeout?: number }[] }[] };
};
const bash = (command: unknown, extra: Record<string, unknown> = {}) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, ...extra });
const sub = { agent_id: 'agent-1', agent_type: 'minions:engineer' };
const decision = (o: { stdout?: string }) => (o.stdout ? (JSON.parse(o.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput : null);

describe('coordinatorOnlyWorkCommand: command position, not raw text', () => {
  it.each([
    // Plain, with flags, paths, assignments, quoting and separators.
    'minions work run lease-1',
    'minions work claim task-1 --json',
    'minions work release lease-1 --reason x',
    'minions work integrate --json',
    'cd /x && minions --json work claim task-1',
    '/usr/local/bin/minions work run lease-1',
    "/opt/minions/pkg/node_modules/.bin/minions work 'claim' t",
    'ls; minions work release lease-1',
    '"minions" work "claim" t',
    'm\\inions work run x',
    'MINIONS_X=1 minions work run x',
    'A[0]=1 minions work run x',
    'true || minions work run x &',
    'minions work -- run lease-1',
    'minions\twork\trelease lease-1',
    'minions work run x\r\n',
    '# release it\nminions work release lease-1',
    // Wrappers.
    'command minions work claim t',
    'env -i PATH=/usr/bin minions work claim t',
    'exec minions work release lease-1',
    'nohup minions work run lease-1 &',
    'timeout 5 minions work run lease-1',
    'sudo -u node minions work run lease-1',
    'xargs -I{} minions work release {}',
    'xargs minions work release <<< l',
    'npx minions work run x',
    'eval "minions work" run x',
    'find . -name x -exec minions work release {} \\;',
    "ssh host 'minions work claim t'",
    'su -c "minions work run l"',
    "sh -c 'minions work run lease-1'",
    'bash -lc "minions work claim t"',
    '/bin/bash -lc "minions work release l"',
    'sh -c "bash -c \'minions work release x\'"',
    // Line continuations and redirections, also glued to a word.
    'minions \\\nwork run lease-1',
    'minions work \\\nrelease lease-1',
    'env \\\n  FOO=1 \\\n  minions work claim t',
    'minions work run>/dev/null lease-1',
    'minions>/tmp/log work claim t',
    'minions work release<in lease-1',
    'minions work 2>/dev/null run lease-1',
    'minions 2>&1 work run l',
    'minions work run&>/dev/null lease-1',
    'minions work run l<<<x',
    // Substitutions.
    'echo $(minions work claim t)',
    'echo "now: $(minions work claim t)"',
    'echo "`minions work run x`"',
    'echo $(echo $(minions work run x))',
    'cat <(minions work claim t)',
    'echo ${X:-$(minions work run x)}',
    'echo "${x:-$(minions work run l)}"',
    'cat <<EOF\n$(minions work claim t)\nEOF',
    'cat <<EOF\n`minions work release lease-1`\nEOF',
    // Compound commands.
    '(cd /w && minions work release lease-1)',
    '((cd /w && minions work run l))',
    '{ minions work claim t; }',
    'if true; then minions work run x; fi',
    'case x in x) minions work run l;; esac',
    'for i in 1; do minions work run l; done',
    'f() { minions work run l; }; f',
    'function f { minions work run l; }; f',
    'echo "a|b" | minions work claim t',
    // The bin target run directly.
    '/opt/minions/pkg/dist/cli.js work run lease-1',
    'node /opt/minions/pkg/dist/cli.js work release lease-1',
    'node ./dist/cli.js work claim t',
    'node dist/cli.mjs work run l',
    'node --enable-source-maps /opt/minions/pkg/dist/cli.js --json work release x',
    // Beside a heredoc, after an arithmetic shift (which starts none), or in an unterminated quote (fails closed).
    "minions work release lease-1 --reason x <<'EOF'\nbody\nEOF",
    "cat <<'EOF'\nminions work release lease-1\nEOF\nminions work run lease-1",
    'cat <<EOF; minions work run l\nbody\nEOF',
    'cat <<-EOF\n\tbody\n\tEOF\nminions work run l',
    '(( x = 1 << 2 ))\nminions work run l',
    'echo $(( 1 << 2 ))\nminions work run l',
    'x=$((1<<2))\nminions work release l',
    'echo $(( (1 << 2) > 3 )); minions work claim t',
    'x=$(( 1 > 2 )); minions work run l',
    '(( a > b )) && minions work claim t',
    'git commit -m "minions work run',
    // A script fed to a shell on stdin.
    'bash <<EOF\nminions work run l\nEOF',
    "sh <<'EOF'\nminions work claim t\nEOF",
    'sudo bash -s <<-EOF\n\tminions work release l\n\tEOF',
    'bash <<< "minions work run l"',
    'echo minions work run l | bash',
    "printf '%s\\n' 'minions work run l' | sh",
    "printf 'cd /w\\nminions work claim t\\n' | bash",
    "echo 'minions work release l' |& bash -s",
    'echo "minions work run l" |\n  bash',
    "cat <<'EOF' | bash\nminions work run l\nEOF",
    'cat <<EOF | bash\nminions work run l\nEOF',
    '(( x << 1 )); bash <<EOF\nminions work run l\nEOF',
    'echo $((1<<2)) $(( (1<<2) + 1 )); bash <<EOF\nminions work release l\nEOF',
    'echo "$((" ; bash <<<"minions work run l"',
    'echo "a << b"; bash <<<"minions work run l"',
  ])('denies a subagent %j', (cmd) => {
    expect(coordinatorOnlyWorkCommand(cmd)).toBe(`minions work ${cmd.match(/\b(run|claim|release|integrate)\b/g)!.at(-1)}`);
    expect(decision(preBashHook(bash(cmd, sub)))?.permissionDecision).toBe('deny');
  });

  it.each([
    'minions work submit lease-1 --role engineer --json',
    'cd /w && minions work submit lease-1 --role engineer --result-file /s/r.json',
    'cd /w && minions work brief lease-1 --role tester --json',
    'minions status --json',
    'minions --help',
    'echo minions; work run',
    'npm test',
    'minions-sandbox work run',
    // The command named in a heredoc body, a commit message, a pattern, a comment, a file name or a string.
    "minions work submit lease-1 --role tester --json <<'RESULT'\n{\"findings\":[\"run minions work release lease-1; then minions work claim t\"]}\nRESULT",
    'minions work submit lease-1 --role tester --json <<RESULT\n{"findings":["repro: minions work release lease-1 | minions work run x"]}\nRESULT',
    'cat <<-EOF > /s/notes\n\tminions work run x\n\tEOF',
    'git commit -F - <<EOF\nminions work claim stuff\nEOF',
    'git commit -F - <<EOF\nbash minions work run\nEOF',
    'git commit -m "Add the process runner (minions work run) and the fake harness"',
    "git commit -m \"$(cat <<'EOF'\nDon't let minions work release end the lease (or minions work run)\n\nBody.\nEOF\n)\"",
    'git commit -m "unbalanced',
    'timeout 60 git commit -m "minions work run"',
    'sh -c \'git commit -m "minions work release x"\'',
    'grep -rn "minions work run" docs | head',
    "grep -rn 'minions work run\\|minions work claim' src test",
    "rg 'minions work (run|claim|release)' src",
    "sed -i 's/minions work run/x/' notes.md",
    'git grep -n "cli.js work run"',
    'echo "use: minions work claim <task>"',
    'npm test # then minions work release lease-1',
    'cat docs/minions-work-run.md',
    'npm test > minions; work run',
    'cat <<< "minions work run x"',
    // Output that reaches no shell, and shells that get other input.
    'echo minions work run l | grep minions',
    'echo minions work run l || bash -c true',
    "cat <<'EOF'\nminions work run l\nEOF\nbash -c 'npm test'",
    'echo "minions work run l" > notes.txt; bash ./check.sh',
    'echo x | tr a b | bash',
    'node - <<EOF\nconsole.log(1)\nEOF',
    'function f { npm test; }; f',
    // Arithmetic beside a heredoc.
    'echo $(( 1 << 2 )) > out.txt',
    'echo $(( 1 < 2 )) ; cat <<EOF\nok\nEOF',
    '(( x << 1 )); cat <<EOF\nminions work run l\nEOF',
    'echo "a << b"; cat <<EOF\nminions work run l\nEOF',
  ])('allows a subagent %j', (cmd) => {
    expect(coordinatorOnlyWorkCommand(cmd)).toBeNull();
    expect(preBashHook(bash(cmd, sub)).stdout).toBeUndefined();
  });

  it('leaves other coordinator verbs to the state guard, which denies them', () => {
    expect(coordinatorOnlyWorkCommand('minions work cancel lease-1')).toBeNull();
    expect(decision(preBashHook(bash('minions work cancel lease-1', sub)))?.permissionDecision).toBe('deny');
  });

  it('fails closed on a line it cannot scan, but only when the raw text names the command', () => {
    expect(coordinatorOnlyWorkCommand("echo 'unterminated; minions work run x")).toBe('minions work run');
    expect(coordinatorOnlyWorkCommand('echo "unterminated $(minions work claim t')).toBe('minions work claim');
    expect(coordinatorOnlyWorkCommand("echo 'unterminated; npm test")).toBeNull();
    const deep = `${'$('.repeat(40)}minions work release x${')'.repeat(40)}`;
    expect(coordinatorOnlyWorkCommand(deep)).toBe('minions work release');
  });
});

describe('preBashHook', () => {
  it('any non-null agent_id marks a subagent (fail closed), with or without agent_type', () => {
    for (const agent_id of ['', 0, false, {}, 'x']) expect(decision(preBashHook(bash('minions work claim t', { agent_id })))?.permissionDecision).toBe('deny');
  });

  it('allows the coordinator (no agent_id)', () => {
    for (const verb of ['claim task-1 --json', 'run lease-1', 'release lease-1 --reason x']) {
      expect(preBashHook(bash(`minions work ${verb}`))).toEqual({ reason: 'allow: Bash from the coordinator' });
    }
    expect(preBashHook(bash('minions work claim task-1 --json', { agent_id: null })).stdout).toBeUndefined();
  });

  it('fails closed on input it cannot decide', () => {
    for (const input of [null, [], 'x', { tool_name: 'Read', tool_input: { command: 'ls' } }, { tool_name: 'Bash' }, bash(42), bash(undefined, sub)]) {
      expect(decision(preBashHook(input))?.permissionDecision).toBe('deny');
    }
  });

  it('runHook pre-bash denies unparseable input and needs no runtime context', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true); // runHook prints the decision for Claude Code
    try {
      const load = async () => { throw new Error('no context'); };
      expect(decision(await runHook('pre-bash', load, '{broken'))?.permissionDecision).toBe('deny');
      expect(decision(await runHook('pre-bash', load, JSON.stringify(bash('minions work run x', sub))))?.permissionDecision).toBe('deny');
      expect((await runHook('pre-bash', load, JSON.stringify(bash('ls', sub)))).stdout).toBeUndefined();
      expect(out).toHaveBeenCalledTimes(2);
    } finally { out.mockRestore(); }
  });
});

describe('the plugin hooks.json Bash entry', () => {
  const entry = template.hooks.PreToolUse.find((h) => h.matcher === 'Bash')!;
  const command = entry.hooks[0]!.command;

  it('is the documented command, with an entry timeout above the wrapper timeout', () => {
    expect(command).toBe(PRE_BASH_HOOK_COMMAND);
    expect(entry.hooks[0]!.timeout).toBeGreaterThan(20);
  });
});

describe('scanShell: stdin, pipes and arithmetic', () => {
  it('keeps heredoc bodies and here-strings as the stdin of their command', () => {
    const r = scanShell("cat <<A <<<'x y'; wc <<-B\nbody a\nA\n\tbody b\n\tB");
    expect(r.commands).toEqual([['cat'], ['wc']]);
    expect(r.stdin.get(r.commands[0]!)).toEqual(['x y', 'body a']);
    expect(r.stdin.get(r.commands[1]!)).toEqual(['body b']);
  });
  it('links each pipeline stage to the one before it, not across || or ;', () => {
    const r = scanShell('a 1 | b 2 |& c; d || e');
    expect(r.commands).toEqual([['a', '1'], ['b', '2'], ['c'], ['d'], ['e']]);
    expect(r.pipedFrom.get(r.commands[1]!)).toBe(r.commands[0]);
    expect(r.pipedFrom.get(r.commands[2]!)).toBe(r.commands[1]);
    expect(r.pipedFrom.has(r.commands[3]!)).toBe(false);
    expect(r.pipedFrom.has(r.commands[4]!)).toBe(false);
  });
  it('reads < and > inside (( )) and $(( )) as characters, outside as redirections', () => {
    expect(scanShell('(( x = 1 << 2 ))\nnext').commands).toEqual([['x', '=', '1', '<<', '2'], ['next']]);
    expect(scanShell('echo $((1<<2)) >out\nnext').commands).toEqual([['1<<2'], ['echo', '\u0000'], ['next']]);
  });
});

// Task-96: the live Claude run carries the runtime's Claude credential, so it is coordinator-only, and the mounted
// secrets dir is protected from worker tool calls like the state dir.
describe('coordinator live-run and the secrets dir (task-96)', () => {
  const guard = stateGuard({ state: '/state', tmp: '/home/node/.cache/tmp', secretsDir: '/opt/minions/secrets' });
  const read = (file_path: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path }, cwd: '/workspace/worktrees/t', ...sub });

  it.each(['minions coordinator live-run -- -p', 'minions --json coordinator live-run --dry-run', 'cd /x && minions coordinator --keep-dir live-run'])('denies %j to a worker', (cmd) => {
    expect(coordinatorOnlyWorkCommand(cmd)).toBe('minions coordinator live-run');
    expect(decision(preBashHook(bash(cmd, sub), guard))?.permissionDecision).toBe('deny');
  });

  // Session verbs that move messages between sessions (handover, send) are coordinator-only too.
  it.each([
    ['minions coordinator handover thread:1 --json', 'handover'],
    ['minions --json coordinator handover thread:1', 'handover'],
    ["cd /x && minions coordinator send task:task-1 <<'MSG'\nhi\nMSG", 'send'],
    ['minions coordinator send general --json', 'send'],
  ])('denies %j to a worker', (cmd, verb) => {
    expect(coordinatorOnlyWorkCommand(cmd)).toBe(`minions coordinator ${verb}`);
    expect(decision(preBashHook(bash(cmd, sub), guard))?.permissionDecision).toBe('deny');
    expect(preBashHook(bash(cmd, {}), guard)).toEqual({ reason: 'allow: Bash from the coordinator' });
  });

  it('allows the coordinator and other coordinator subcommands', () => {
    expect(preBashHook(bash('minions coordinator live-run -- -p', {}), guard)).toEqual({ reason: 'allow: Bash from the coordinator' });
    expect(coordinatorOnlyWorkCommand('minions coordinator status')).toBeNull();
  });

  it('denies a worker reading the headless token, by Bash or the Read tool; the hook filters forward such calls', () => {
    expect(decision(preBashHook(bash('cat /opt/minions/secrets/claude-headless-token', sub), guard))?.permissionDecision).toBe('deny');
    expect(decision(preFileHook(read('/opt/minions/secrets/claude-headless-token'), guard))?.permissionDecision).toBe('deny');
    expect(decision(preFileHook(read('/workspace/worktrees/t/src/a.ts'), guard))).toBeNull();
    expect(PRE_BASH_HOOK_COMMAND).toContain('/secrets');
    expect(PRE_FILE_READ_HOOK_COMMAND).toContain('/secrets');
    expect(stateGuard().roots.some((r) => r.endsWith('/secrets'))).toBe(true); // the default guard (runtimePaths) protects it
  });
});
