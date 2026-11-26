# Telegram channel package: leaving the repo (publish notes)

Status: notes (task-184), nothing done yet. Moving the package out and publishing need the owner's go-ahead.
Package: [packages/telegram-channel](../../packages/telegram-channel/README.md); design: [telegram-plugin.md](telegram-plugin.md).

## 1. Split with history

`git subtree split --prefix=packages/telegram-channel -b telegram-channel-split`, then push that branch to the new,
empty repo as `main`. It keeps the package's commits and needs no rewrite of this repo. `git filter-repo
--subdirectory-filter packages/telegram-channel` (in a fresh clone) gives the same result and is the choice if paths
must also be renamed. History before task-181 (the `src/telegram` era) stays here; the split starts at the move.

## 2. Make it stand alone (in the new repo, before the first publish)

- **Tests that are minions glue move back here first.** The package's `test/channel.test.ts`,
  `host-channel-launch.test.ts`, `launch.test.ts` and `wrapper-signals.test.ts` test minions code (`src/telegram`,
  `src/runtime`) and go to this repo's `test/telegram/` before the split (with their `test/tiers.ts` entries). `access.test.ts` and `channel-lock-processes.test.ts` import
  `tmp` from `test/runtime/fixtures.ts`: copy that helper into the package's `test/`.
- **Copies of the test guards.** Here the package tests run under the repo's vitest config, so the guards in
  `test/setup/` apply. The new repo needs its own copies, wired the same way in its `vitest.config.ts`:
  - `claude-guard.ts` (setupFiles) and `global.ts` (globalSetup): no test starts `claude` against the real
    `~/.claude` (a session there loads the user's channel plugins and steals the bot's poller);
  - `no-subprocess.ts` (setupFiles) and `no-subprocess-report.ts` (globalSetup): the unit tier spawns nothing; the
    subprocess files (`channel-lock-processes.test.ts`, listed in `test/tiers.ts` here) form an integration tier;
  - `tmpdir.ts` (setupFiles): temp data under `TMPDIR`, never in the checkout.
  Keep `import-boundary.test.ts`: after the split it guards against imports leaving the package.
- **Build and tooling.** Add devDependencies `esbuild`, `typescript`, `vitest`, `@types/node`; a `tsconfig.json`
  (from this repo's, `include: ["src", "test"]`); scripts `build` (as today), `typecheck`, `test`. Still no runtime
  `dependencies`.
- **package.json:** drop `"private": true`; set `"license": "MIT"`, `"repository"`, `"engines": { "node": ">=22" }`,
  `"files": ["plugin", "src", "README.md", "LICENSE"]` (with `plugin/server/cli.js` built by `prepublishOnly`), and
  point `"main"`/`"exports"` at a compiled entry (or ship `.ts` only for the plugin and document that).
- **README:** replace the minions-specific paths (`src/telegram/channel-config.ts`, "repo root" build) with the new
  repo's; the option table stays in the README as the single copy.

## 3. Name, version, license

- **npm name:** `claude-telegram-channel` (unscoped; check `npm view claude-telegram-channel` at publish time),
  fallback `@antoniibelyshev/telegram-channel`. The plugin name stays `telegram-channel`.
- **Version:** first publish `0.1.0` (today's `package.json`); semver from then on, minor bumps while Claude Code
  channels are a research preview. Tag `v<version>` in the new repo.
- **License:** MIT, `packages/telegram-channel/LICENSE` (a copy of this repo's). Keep the copyright line.

## 4. Minions after the split

Switch the relative import (`../../packages/telegram-channel/src/index.js`) to the npm package (bundled by esbuild,
so `dist/cli.js` stays dependency-free), add it as a devDependency, then delete `packages/telegram-channel`, its
entries in `test/tiers.ts`, `tsconfig.json`, `vitest.config.ts`, `esbuild.config.mjs` and
`scripts/source-fingerprint.mjs`, and repoint the docs (guide, telegram-channel.md) at the new repo.
