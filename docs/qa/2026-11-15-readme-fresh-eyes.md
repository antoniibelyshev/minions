# README fresh-eyes review, 2026-11-15

Goal: someone given only README.md can go from nothing to a working team. Step 1 below was written from README.md alone (as of main 5aee742), before opening any other file. Step 2 checks each doubt against the product.

## Step 1: steps and doubts from the README alone

1. Check the requirements: macOS, Docker Desktop, Node.js 22.13+, a Claude account; Telegram optional.
   - D1. Must Docker Desktop be running (not just installed) before `minions setup`, or does setup start it?
   - D2. "Claude account": which kind (Pro/Max subscription, API key)? When and how do I log in?
   - D3. "Telegram is optional": what do I lose without it, and how do I add it later?
   - D4. Is git needed? `npm install -g github:...` presumably clones with git, which is not listed.
2. `npm install -g github:antoniibelyshev/minions`
   - D5. Does this work without git installed? Does it need `sudo` on a system Node?
3. `minions setup path/to/your/repo`
   - D6. What does setup ask for, and how long does it take (image build)?
   - D7. Must the repo be a git repo with a commit / a clean tree? Does setup change files in it (e.g. add `.minions/`), and should I commit them?
   - D8. The intro says agents run in a Docker container: is that the only option?
4. `minions start`
   - D9. Do I run it from inside the repo, or does it remember the project from setup? What if I have several projects?
   - D10. "attach to the coordinator": how do I detach without stopping the team?
5. Talk to the coordinator.
   - D11. How does the team know what to work on beyond my requests? (The intro mentions "standing goals" only in the showcase; nothing says where goals live.)
6. `minions status`, `minions pull`.
   - D12. Where does the team's work end up before `pull`? Does `pull` touch my current branch / uncommitted changes?
7. `minions down`.
   - D13. Does `down` stop the Docker container and spending? What is "data", where is it kept, how do I remove everything?

## Step 2: each doubt checked against the product

Sources: `minions setup --help` and `minions --help` (run from source), the step list in the header of `src/host/setup.ts` and its final `nextSteps`, `dockerUnavailable` in `src/host/install.ts`, docs/guide.md "Requirements", "Install in another project", "Quickstart", "Communication", "Running without Docker", and the walkthrough test in `test/host/setup.test.ts` ("minions setup: scripted onboarding walkthrough").

Who answers it: **setup** (setup tells the user on its own at the right moment), **README**, or **neither**.

| Doubt | Finding | Answered by (before) | After the fixes |
| - | - | - | - |
| D1 Docker must be running | With the docker runtime, init (run by setup) probes `docker info`; a stopped daemon fails with "Docker daemon is not reachable ... Start Docker Desktop (or install Compose v2), then rerun", and names the host runtime as the explicit alternative. Clear, but only after the user has started. | setup (as an error) | README says "Docker Desktop (running)" |
| D2 Claude account / login | Setup asks the authorization method only when `minions defaults` does not answer it, and its final next steps say "First time only: log in to Claude inside the coordinator session with /login" (host runtime: your existing Claude Code login). Guide "Requirements" also allows an API key. | setup | unchanged (setup is enough) |
| D3 What "Telegram is optional" skips | Telegram is the remote-control channel; without a token `communication.channel` `auto` means terminal (guide "Communication"). Setup asks "Set up Telegram?" with the explanation "without it you use the terminal" (walkthrough test) and prints how to enable it later. Publishing (pushing approved work after a tap in Telegram) is also offered and needs Telegram; without it you push yourself, which the README already says. | setup | README says "without it you talk to the team in the terminal" |
| D4/D5 git needed for `npm install -g github:...` | npm clones the repository and builds `dist/` in `prepare` (guide "Install in another project"); npm needs a `git` binary for a `github:` spec and fails before minions runs. git was not listed. `sudo`: not covered by the README or the guide; a user-owned Node (nvm, Homebrew) avoids it. | neither | README lists git |
| D6 What setup asks, how long | Setup explains each step before its prompt (walkthrough test asserts an explanation before every prompt): mode first, Claude auth / git identity if not in defaults, Telegram, publishing, runtime start; it warns "the first run builds the runtime image; this can take a few minutes". | setup | unchanged |
| D7 Repo requirements, files written | Needs a git repository; no remote needed (guide "Requirements"). Shared install writes `.minions/config.json` and `.minions/README.md` (`setup --help`), private writes nothing; the plan is shown before any write and the step preserves uncommitted changes. Whether to commit `.minions/` is in the guide ("you may commit it"). | setup (plan review) | unchanged |
| D8 Docker the only option? | No: a new `supervised` project runs on the host unless `--runtime` or `minions defaults` say otherwise (guide "Running without Docker", "What changes in host mode"), and setup's mode question is the first one. The README's "Agents run in a Docker container; your Mac runs only the `minions` CLI" was therefore **wrong for supervised mode**, the mode a cautious new user may pick. Setup itself says which runtime it uses ("The agents run on this Mac as your user ..."). | setup; README misleading | README intro now says Docker by default, supervised runs on your Mac, with a link |
| D9 Where to run `minions start` | Setup's next steps print `cd <repo> && minions start`; the commands resolve the project from the current repository. The README did not say so. | setup | README: "Run these inside your repository:" |
| D10 Detach without stopping | Setup's next steps: "detach with Ctrl-b d, it keeps running". Not in the README or the guide's everyday table. | setup | unchanged (setup is enough) |
| D11 Standing goals | The team plans from `goals.md` next to the project config (`.minions/goals.md` shared, the project directory under the minions home private), copied in at `minions start` (guide, "Standing goals and planning wakes"). Setup does **not** create the file and does not mention it; without it the team works only on requests, which is still a working team. | neither | README points to `goals.md` and the guide paragraph |
| D12 Where work lands, what `pull` does | Work lands as local commits on agent branches in the runtime's own clone, never in the owner's checkout. `minions pull` fetches them into `refs/remotes/minions/*` and fast-forwards the base branch only when the checkout is clean and on it (`pull --help`; guide "Delivery, review, and merging"). The README's "bring the team's work into your checkout, then git push" is accurate at this length. | README + `pull --help` | unchanged |
| D13 What `down` does | `down` removes the container (volumes kept) or stops the host tmux server (`--help`, guide "Everyday use"); `minions start` resumes; `minions uninstall` removes everything (in `minions --help` and the guide). README "stop the team; data is kept" is accurate. | README | unchanged |

Contradiction check after the fixes: README "macOS" is narrower than the guide (Linux is a preview), not contradictory; "Docker Desktop (running)" matches the guide's requirement for the default runtime; the host-runtime sentence matches "Running without Docker"; "Telegram ... terminal" matches "Communication" (`auto`). The links resolve to existing headings (`## Running without Docker`, `### Worker hand-offs (briefs and results through files)`, which holds the goals paragraph).

Follow-up notes (setup, not the README, is the gap; out of scope here):
- Setup could offer to create a starter `goals.md` (or at least mention it in its next steps), so the "plans its own next steps" behaviour from the README showcase is reachable without the guide.
- The guide has no short "Goals" heading; the goals paragraph sits under "Worker hand-offs", so the README links to an anchor whose title does not match. A dedicated `### Standing goals` heading would give a stable link.

## Step 3: README changes made

Install plus Use (non-blank lines from `## Install` up to `## Docs`): 14 before, 15 after. README: 33 lines before, 35 after.

1. Intro: "Agents run in a Docker container; your Mac runs only the `minions` CLI." became "By default agents run in a Docker container ...; `supervised` mode runs them on your Mac instead ([Running without Docker](...))." (D8, was wrong for supervised mode.)
2. Install requirements: added `git` and "(running)" after Docker Desktop, and what no Telegram means: "without it you talk to the team in the terminal". (D1, D3, D4.)
3. Use: added "Run these inside your repository:". (D9.)
4. Use: added one sentence pointing to `goals.md` and the guide. (D11.)

## Step 4: verdict

With these changes, a new user following only the README installs the CLI, runs `minions setup`, which asks and explains everything else (mode, Claude login, Telegram, runtime, attach and detach), and gets a running coordinator to talk to. The remaining gaps (sudo for a system-wide Node, a starter goals file) do not stop a working team.

Verdict: pass
