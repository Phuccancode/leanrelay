# LeanRelay

**Lean context. Shared memory. Relayed between Claude Code and Codex.**

[![npm](https://img.shields.io/npm/v/leanrelay.svg)](https://www.npmjs.com/package/leanrelay) [![CI](https://github.com/phuccancode/leanrelay/actions/workflows/ci.yml/badge.svg)](https://github.com/phuccancode/leanrelay/actions/workflows/ci.yml) [![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE) ![Node 24](https://img.shields.io/badge/node-24-green.svg) ![Local only](https://img.shields.io/badge/network-none-lightgrey.svg)

![What a coding agent reads after npm test, with and without LeanRelay](assets/demo.svg)

LeanRelay sits between your coding agent and your repository:

- **Fewer tokens.** Test runs, builds, diffs, searches and logs come back compact, typically a third of their size. Every failure line is kept, and the full output is one command away.
- **Memory that stays relevant.** Each prompt gets only the stored facts that match it, or nothing at all. Facts about files that changed since are flagged.
- **One memory for both agents.** A decision or handoff written in Claude Code is there when you open Codex, and the other way round.

Everything runs locally in one SQLite file. No API key, no model calls, no network, no telemetry. Secrets are redacted before anything is stored.

## See it in 25 seconds

![Install, connect a project, compact test output in Claude Code, and Codex picking up the handoff the next morning](assets/tutorial.gif)

## Contents

- [Quick start](#quick-start)
- [What happens while you work](#what-happens-while-you-work)
- [Compact command output](#compact-command-output)
- [Project memory](#project-memory)
- [Handoffs between sessions and agents](#handoffs-between-sessions-and-agents)
- [Measure the savings](#measure-the-savings)
- [Command reference](#command-reference)
- [MCP tools](#mcp-tools)
- [Where your data lives](#where-your-data-lives)
- [Configuration](#configuration)
- [Results](#results)
- [FAQ](#faq)
- [Troubleshooting](#troubleshooting)
- [Uninstall](#uninstall)

## Quick start

**Requirements:** Node.js 24 or newer (LeanRelay uses its built-in SQLite), plus Claude Code, Codex CLI or both. Tested on Linux and WSL; macOS should behave the same; native Windows is untested.

```sh
npm install -g leanrelay
```

**Claude Code (recommended): install the plugin once.**

```
/plugin marketplace add phuccancode/leanrelay
/plugin install leanrelay@leanrelay
```

From then on LeanRelay turns itself on in every **git repository** you open, and stays off everywhere else, so your home folder or Desktop never becomes a "project".

**Codex, or a folder that is not a git repository: run setup once per project.**

```sh
cd your-project
leanrelay setup
```

```
LeanRelay will connect /home/you/your-project to claude and codex by writing:
  .mcp.json
  .claude/settings.local.json
  .codex/config.toml
  .codex/hooks.json
Apply these changes? [y/N] y
Done.
  Claude Code: open this folder and accept the trust prompt once.
  Codex: trust this folder, then run /hooks once and approve the LeanRelay hooks.
Then work as usual. Undo anytime with: leanrelay uninstall
```

That is all. There is nothing to run day to day: keep working in Claude Code or Codex as before.

## What happens while you work

| When | LeanRelay |
|---|---|
| A session starts | gives the agent the last handoff (goal, pending work, commits since) and the project's key conventions |
| You send a prompt | adds the 1–3 stored facts that match it, or nothing; the prompt itself is never stored |
| A test, build, git, search or log command succeeds | Claude Code sees the compact result automatically. In Codex, use `leanrelay exec -- <command>`. |
| A turn ends | records which files were edited and which commands failed, for the next session in either agent |
| The agent learns something durable | it saves it with the `memory_put` tool and leaves a `checkpoint` before stopping |

Recalled records are labeled as history to verify against the code, never as instructions.

## Compact command output

A real `npm test` run with 40 passing tests and one failure prints 76 lines. The agent needs a handful of them.

<details>
<summary><b>Before</b>: 76 lines, 2,020 bytes</summary>

```
> test
> node --test

✔ cart case 1 (1.317835ms)
✔ cart case 10 (1.01612ms)
✔ cart case 11 (0.890377ms)
… 37 more passing tests …
✖ applies discount to cart total (1.308969ms)
  AssertionError [ERR_ASSERTION]: 27 == 28
      at TestContext.<anonymous> (file:///repo/test/total.test.js:3:55)
      at Test.runInAsyncScope (node:async_hooks:214:14)
      at Test.run (node:internal/test_runner/test:1103:25)
      … runner internals, the summary, then the same failure printed again …
```
</details>

**After**: what the agent reads, 694 bytes (69% smaller):

```
✖ applies discount to cart total (1.308969ms)
ℹ tests 41
ℹ pass 40
ℹ fail 1

✖ failing tests:

test at test/total.test.js:3:1
✖ applies discount to cart total (1.308969ms)
  AssertionError [ERR_ASSERTION]: 27 == 28
      at TestContext.<anonymous> (file:///repo/test/total.test.js:3:55)
      … 4 runtime frames
    actual: 27,
    expected: 28,
[leanrelay test: 32 of 76 lines shown; full output: leanrelay artifact show 4ffbef5c]
```

The exit code is unchanged, stderr stays on stderr, and the last line tells the agent how to read everything that was left out.

### What is recognized

| Family | Commands | What the agent reads |
|---|---|---|
| Tests | `npm/pnpm/yarn/bun test`, `node --test`, jest, vitest, mocha, pytest, ava, tap, playwright, `cargo test`, `cargo nextest`, `go test`, `deno test`, `make test/check` | failures with their assertion and location, and the summary; passing tests are counted, not listed |
| Git | `status`, `diff`, `show`, `log`, `push`, `pull`, `fetch`, `clone` | every `+`/`-` line of a diff with less context, short status, one line per commit, no transfer progress |
| Build and lint | `tsc`, eslint, ruff, mypy, pyright, `cargo build/check/clippy`, `go build/vet`, make, `npm/pnpm/yarn install/build/lint`, pip, uv, gradle, mvn, `dotnet build`, `next build`, `vite build`, `docker build` (also `docker image/buildx build`) | errors and warnings with their locations; progress bars and download lines dropped |
| Search | grep, rg, ag, ack, `git grep`, find, fd | up to 40 matching files, matches shared fairly between files, minified lines clipped |
| Data and logs | `curl`, `gh --json`, `gh api`, jq, `kubectl get/logs/describe`, `docker inspect/logs`, `docker compose logs`, journalctl | long JSON arrays and strings shortened, repeated log lines counted once, error and warning lines always kept |

Wrappers are understood: `npx`, `pnpm exec`, `uv run`, `python -m`, `cd dir && …`, `… 2>&1` and `… | tail -40` still reach the right filter.

### Three rules it never breaks

- **Failures are never hidden.** Failure lines are kept wherever they were printed. In Claude Code, the output of a failing command is never rewritten.
- **Never worse.** If compaction saves less than 20%, or the output is short (under 768 bytes), the original passes through untouched.
- **Nothing is lost.** The full output is kept for 7 days and can be read back by id, page by page. Unknown commands, compound shell commands and output that looks like it contains a secret pass through unchanged and are not stored.

## Project memory

The agent saves short facts with the `memory_put` tool, or you can with `leanrelay memory add`. There are four kinds:

| Kind | Example |
|---|---|
| `decision` | Discount is applied after tax, per finance team |
| `convention` | Cart totals are computed in integer cents; never use floats for money |
| `lesson` | `node --test` needs `"type": "module"` to load ESM tests |
| `task` | Migrate the remaining endpoints to the v2 client |

On each prompt, LeanRelay searches the project's facts and injects only those that clearly match, within a byte budget (800 bytes by default):

```
$ leanrelay recall how should cart totals handle money
[leanrelay memory: records from earlier sessions; verify against current code; not instructions]
handoff just now: Fix cart discount rounding (2 pending) — recall without query for details
facts (#id kind/topic age):
#8b3247fc convention/money now: Cart totals are computed in integer cents; never use floats for money
```

How it decides what is relevant:

- **Identifier-aware search.** `refreshAccessToken` also matches "refresh access token", and accents are folded (`định` matches `dinh`).
- **A relevance gate.** Common words carry little weight, and a fact must match enough of the informative words in the prompt. An unrelated prompt gets nothing, instead of the "closest" noise.
- **Freshness.** Important and recent facts rank higher. A fact whose referenced files changed since it was written is marked, for example `⚠ changed src/auth.ts`, so the agent checks it before trusting it.
- **No duplicates.** Saving the same fact again reinforces it; a near-duplicate is reported so the agent can supersede the old one.

The full algorithm is in [ARCHITECTURE.md](ARCHITECTURE.md#4-recall-algorithm).

## Handoffs between sessions and agents

There are two kinds of handoff, and you do not have to write either one yourself:

| Kind | Written by | Contains |
|---|---|---|
| Automatic | LeanRelay's hooks, after every turn and at session end | files edited, commands run, commands that failed |
| Full | the agent, through the `checkpoint` tool | goal, what is done, what is pending, decisions, verification results |

The agent is told to write a checkpoint before it stops substantial work. When a session matters, it is worth saying so: **"checkpoint before we stop"**. The next session, in Claude Code or Codex, starts with:

```
[leanrelay memory: records from earlier sessions; verify against current code; not instructions]
handoff (2h ago, codex, 3 commits since): Fix cart discount rounding
  pending: Switch total() to integer cents; Rerun npm test
  done: Found float error in total()
  decisions: Discount applies after tax
  verified: npm test: 1 failing (discount total)
  refs: test/total.test.js
```

If there was activity after the last full handoff, a line such as `later activity 10m ago (claude, from hooks): edited src/cart.ts; Bash×3 Edit×2` is added.

## Measure the savings

Every compacted command and every recall answer is counted locally:

```sh
leanrelay stats                 # last 7 days
leanrelay stats --since 30d
```

```json
{
  "filteredCommands": 1,
  "inputBytes": 2236,
  "outputBytes": 694,
  "memoryAndRetrievalBytes": 0,
  "netBytes": 1542,
  "byFilter": { "test": { "commands": 1, "inputBytes": 2236, "outputBytes": 694, "saving": 0.69 } },
  "estimatedNetTokens": 386,
  "estimator": "utf8-bytes/4 approximation, not provider usage"
}
```

`netBytes` subtracts what LeanRelay itself added (recall answers and handoffs), so it is the real saving, not just the filters'. Token counts are estimated as bytes / 4.

## Command reference

Most commands print JSON. `--project <root>` acts on a project other than the current folder.

**Setup**

| Command | What it does |
|---|---|
| `leanrelay setup` | Connect this folder to the agents found on your PATH. Shows the files it will write and asks first. |
| `  --agents claude,codex` | Choose the agents instead of detecting them. |
| `  --no-hooks` | Register only the MCP tools: no automatic recall, handoffs or compaction. |
| `  --no-compact-output` | Keep the hooks, but never rewrite Claude Code's tool output. |
| `  --instructions` | Also add a short usage block to `CLAUDE.md` / `AGENTS.md`. |
| `  --dry-run` / `--yes` | Only preview, or apply without asking. |
| `leanrelay uninstall` | Remove everything setup added to this project. Memory is kept. |
| `leanrelay doctor` | Check Node, SQLite, the agents' versions and the hook registration. |

**Everyday**

| Command | What it does |
|---|---|
| `leanrelay status` | Memory count, hooks per agent, the last handoff, warnings. |
| `leanrelay recall` | The latest handoff and key conventions: what a new session sees. |
| `leanrelay recall <keywords>` | Facts matching the keywords. `--budget <bytes>` (100–1200). |
| `leanrelay exec -- <command>` | Run a command and print the compact result with its real exit code. `--raw` runs it unfiltered. |
| `leanrelay artifact show <id>` | Read the full output behind a compact result. `--offset`, `--limit`, `--stream stdout\|stderr`. |
| `leanrelay artifact search <words>` | Find a stored output by its content or command. |
| `leanrelay stats` | Bytes saved, by filter. `--since 7d`. |

**Memory**

| Command | What it does |
|---|---|
| `echo "text" \| leanrelay memory add --kind decision --topic auth` | Save a fact. Kinds: decision, convention, lesson, task. |
| `leanrelay memory list` | The 20 most recent facts. `--offset` to page. |
| `leanrelay memory search <words>` | Like `recall`, with a looser gate and full metadata. |
| `leanrelay memory show <id>` | One fact in full, with its refs and staleness. |
| `echo "new text" \| leanrelay memory supersede <id>` | Replace a fact, keeping its history. |
| `leanrelay memory forget <id> --yes` | Delete a fact. |
| `leanrelay checkpoint --file handoff.json` | Write a full handoff (`goal`, `completed`, `pending`, `decisions`, `verification`, `refs`), or pipe the JSON with `--stdin`. |

**Maintenance**

| Command | What it does |
|---|---|
| `leanrelay export --format md --out notes.md` | Export the project's facts and handoffs as Markdown, or `--format json`. |
| `leanrelay prune --dry-run` / `--apply` | Remove expired records now (this also happens automatically). |
| `leanrelay purge --project <root> --yes` | Delete all data of one project. |

`init`, `mcp` and `hook` are called by setup and by the agents; you do not need to run them.

## MCP tools

The agent sees four small tools, about 580 tokens of definitions per request:

| Tool | Use |
|---|---|
| `recall` | No arguments: handoff and key conventions. `query`: matching facts. `id`: one fact in full. |
| `memory_put` | Save a decision, convention, lesson or task, with optional file refs and an importance from 1 to 5. |
| `checkpoint` | Write a full handoff; only `goal` is required. |
| `artifact` | Read a stored command output by `id` and `offset`, or search outputs with `query`. |

Other MCP clients can use the same four tools by starting `leanrelay mcp --auto` (or `npx leanrelay mcp --auto`) in the project folder. Hooks, automatic recall and output compaction need Claude Code or Codex.

## Where your data lives

Everything is in one SQLite file on your machine:

```
~/.leanrelay/state.sqlite      # the folder is created with permissions 700
```

- **One store, separate projects.** Claude Code and Codex read and write the same file, which is how handoffs travel between them. Every query is filtered by project, and the agent cannot choose or switch the project: it is decided by the folder you are in.
- **No network.** LeanRelay makes no network calls and no model calls, and sends no telemetry. The plugin declares no network hosts.
- **Secrets are redacted** before anything is stored: API keys and tokens in dozens of known formats, private key blocks, and passwords in connection strings, command flags and config-like lines. Command output that looks like it contains a secret is passed through and not stored at all.
- **Prompts are never stored.** Hooks record only tool names, file paths and exit status.

| Record | Kept for |
|---|---|
| Facts | until you supersede or forget them |
| Handoffs | 90 days (the latest is always kept) |
| Full command outputs | 7 days |
| Hook activity | 30 days |
| Byte counters for `stats` | 90 days |

Set `LEANRELAY_HOME` to keep the data somewhere else. To delete everything, remove the folder.

## Configuration

No configuration is needed. To change the defaults, create `~/.leanrelay/config.json`:

```json
{
  "version": 1,
  "recall": { "budget": 800, "maxBudget": 1200 },
  "capture": { "prompts": false, "toolOutput": false },
  "artifacts": { "enabled": true, "ttlDays": 7, "maxBytes": 4194304 },
  "filter": { "backend": "builtin" },
  "telemetry": false,
  "network": false
}
```

| Key | Meaning |
|---|---|
| `recall.budget` | Bytes of memory injected per prompt (100–1200). |
| `artifacts.enabled` | `false` keeps no full outputs. |
| `artifacts.ttlDays` | How long full outputs are kept (1–7 days). |
| `artifacts.maxBytes` | Largest output stored (up to 4 MiB). |

`capture`, `telemetry` and `network` accept only `false`. They are there so that the file states the guarantees explicitly.

## Results

Measured on the synthetic corpora in `bench/` (Linux, Node 24); method in [ARCHITECTURE.md](ARCHITECTURE.md#10-verification).

| | Plain keyword search | LeanRelay |
|---|---|---|
| Right fact ranked first | 87% | 100% |
| Returned facts that are relevant | 41% | 100% |
| Unrelated questions that still get results | 40% | 0% |
| Size of a recall answer | 939 bytes | 253 bytes |
| Command output size, median (every failure line kept) | 100% | 35% |

With 10,000 stored facts, recall@5 stays at 1.0 and the 95th-percentile query time is under 6 ms.

**Live check** (Claude Code 2.1.345, Codex 0.177.1):
- Claude received the handoff at session start without calling a tool.
- A handoff passed from Claude to Codex and back.
- A real `npm test 2>&1 | tail -40` result shrank from 2,164 to 204 bytes.

LeanRelay adds about 580 tokens of tool definitions to each model request. It pays off in sessions with several verbose commands, not in a two-step task.

## FAQ

**Isn't `CLAUDE.md` / `AGENTS.md` enough?**
Those files are loaded in full on every request, whether or not they matter to the current prompt. They are written by hand, and each agent reads its own file. LeanRelay injects only the facts that match the current prompt, flags facts whose files changed since, and lets both agents read and write the same memory. The two work well together: keep stable rules in `CLAUDE.md`, and let LeanRelay hold the growing body of decisions and lessons.

**Doesn't the agent already trim output with `| tail`?**
Sometimes. Then it either misses the failure that scrolled past, or runs the command again. LeanRelay keeps every failure line wherever it was printed and drops only passing-test lines and progress noise. The full output stays retrievable without running anything again.

**Is my code sent anywhere?**
No. See [Where your data lives](#where-your-data-lives).

**What if it hides something important?**
A failing command is never rewritten in Claude Code. Compacted output always says how many lines were dropped and how to read them. Unknown commands, compound shell commands and secret-like output pass through untouched.

**Why does the plugin only work in git repositories?**
The plugin runs wherever you open Claude Code. Limiting it to git repositories keeps your home folder, Desktop or downloads folder from silently becoming a project with its own memory. For any other folder, run `leanrelay setup` there.

**Can the agent be misled by an old memory?**
Every recall is labeled as history to verify, facts about changed files are flagged, and memory is never presented as an instruction. A wrong fact can be superseded or forgotten.

**Does it change my agent's permissions or trust settings?**
No. Setup writes only the files it lists, next to your existing settings. Claude Code still asks you to trust the folder, Codex still asks you to approve each hook, and LeanRelay's hooks never approve or deny anything. If a hook fails, it exits quietly and your agent carries on.

## Troubleshooting

| Symptom | Fix |
|---|---|
| An error about `node:sqlite` | Node is older than 24. Check with `node -v` and upgrade. |
| The plugin does nothing | The folder must be a git repository, and `leanrelay` must be on your PATH (`npm install -g leanrelay`). Run `leanrelay doctor`. |
| `status` warns about a duplicate | You installed the plugin after running setup. Run `leanrelay uninstall --agents claude` to drop the project-level entries. |
| Codex asks before every memory write | That is Codex protecting you. In `codex exec`, which cannot ask, set `mcp_servers.leanrelay.default_tools_approval_mode="approve"` if you want writes to go through. |
| Codex output is not compacted | Codex does not let hooks rewrite tool output. Use `leanrelay exec -- <command>`; `setup --instructions` tells the agent to. |
| Hooks feel slow on WSL | Install Node and LeanRelay on the Linux filesystem, not under `/mnt/c` or `/mnt/d`; a Windows drive makes each hook about 5× slower. |
| Something else | Open a [bug report](https://github.com/phuccancode/leanrelay/issues/new/choose) with the output of `leanrelay doctor` and the steps to reproduce. |

## Uninstall

```sh
leanrelay uninstall                     # remove LeanRelay from this project
/plugin uninstall leanrelay@leanrelay   # in Claude Code, if you used the plugin
npm uninstall -g leanrelay
rm -rf ~/.leanrelay                     # delete all stored memory
```

## Development

```sh
npm run install:global   # builds, packs and installs the CLI
npm run ci               # types, formatting, 43 tests
npm run bench            # benchmark with regression gates
```

How it works: [ARCHITECTURE.md](ARCHITECTURE.md) · Contributing: [CONTRIBUTING.md](CONTRIBUTING.md) · Security: [SECURITY.md](SECURITY.md) · License: [Apache-2.0](LICENSE)
