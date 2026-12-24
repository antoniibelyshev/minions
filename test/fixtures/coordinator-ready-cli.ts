// The `minions` of the startup prompt tests (bundled by test/runtime/coordinator-ready-tmux.test.ts): the real wrapper,
// watch and hook, with a short ready timeout and without the wrapper's detached helpers.
import { readFileSync } from 'node:fs';
import { wrapperReadyWatch } from '../../src/runtime/commands.js';
import { coordinatorWrapper } from '../../src/runtime/coordinator.js';
import { runHook } from '../../src/runtime/hooks.js';

if (process.argv[2] === 'hook') {
  await runHook('session-start', async () => { throw new Error('unused'); });
  process.exit(0);
}
process.exit(await coordinatorWrapper(async () => JSON.parse(readFileSync(process.env.MINIONS_CONFIG!, 'utf8')), {
  readyWatch: (launch, log) => wrapperReadyWatch(launch, log, { timeoutMs: Number(process.env.READY_TIMEOUT) }),
}));
