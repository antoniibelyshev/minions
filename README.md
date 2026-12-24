# minions

A small Claude Code development team for your Git project. A **coordinator** takes requests from the terminal or Telegram, keeps a backlog, and hands work to **engineer** and **reviewer** workers. Verified work lands as local commits; you push it yourself. The agents run on your Mac in their own clone of the repository, as your user, with their shell commands fenced by the Claude Code sandbox ([The runtime](docs/guide.md#the-runtime), [Security model](docs/guide.md#security-model)).

## Built with minions

[minions-chess-bot](https://github.com/antoniibelyshev/minions-chess-bot): a Rust chess engine with NNUE evaluation, a self-play training loop, an Elo harness and a web UI. It plays at about 2600 Elo (approximate) and was built in 35 tasks over two weeks. The team now plans its own next steps from standing goals.

## Install

Requires macOS (Linux is not supported for now), git, Node.js 22.13+, tmux, the Claude Code CLI, Backlog.md and a Claude account ([runtime tools](docs/guide.md#the-runtime)). Telegram is optional: without it you talk to the team in the terminal.

```sh
npm install -g github:antoniibelyshev/minions
minions setup path/to/your/repo
```

## Use

Run these inside your repository:

```sh
minions start      # start the team and attach to the coordinator
minions status     # queue, workers, spend
minions pull       # bring the team's work into your checkout, then git push
minions down       # stop the team; data is kept
```

Then talk to the coordinator in plain language: "Add rate limiting to the public API", "What's the status?" Standing goals the team plans toward on its own go in `goals.md` ([guide](docs/guide.md#worker-hand-offs-briefs-and-results-through-files)).

## Docs

[Guide](docs/guide.md) · [CLI reference](docs/cli.md) · [Troubleshooting](docs/troubleshooting.md) · [Security model](docs/guide.md#security-model)

MIT licensed, see [LICENSE](LICENSE). Claude Code, which you install yourself, is under Anthropic's own terms.
