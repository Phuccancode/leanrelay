# Architecture

LeanRelay (lean context, shared memory, relayed between agents) is a local layer between a coding agent (Claude Code or Codex CLI) and the repository it works on. It does two jobs:

1. **Memory.** It stores decisions, conventions, lessons, open tasks and session handoffs per project, and it returns only what is relevant, in as few bytes as possible.
2. **Output compaction.** It turns long command output into a short result that still contains every failure detail, and it keeps the full text retrievable.

It makes no model calls, uses no network and runs no daemon. Every request is a short-lived process over one SQLite database.

## 1. Components

```mermaid
flowchart LR
  subgraph Host[Claude Code / Codex]
    A[Agent]
    H[Hook events]
  end
  A -- MCP stdio --> M[mcp: 6 tools]
  A -- shell --> X[leanrelay exec]
  H -- stdin JSON --> K[hook adapter]
  M --> R[Recall engine]
  K --> R
  K --> F[Filter engine]
  X --> F
  M --> W[Memory writer]
  F --> S[(SQLite WAL + FTS5)]
  R --> S
  W --> S
  S --> C[CLI: status, stats, export, prune]
```

| Module | Role |
|---|---|
| `src/store.ts` | Opens the state database (private directory, file checks, WAL, migrations with a backup before upgrade) and resolves the project. |
| `src/memory.ts` | Writes facts and handoffs; runs recall and renders it within a byte budget. |
| `src/recall.ts` | Query building, accent folding, identifier splitting, IDF and staleness. |
| `src/filters/` | Command recognition and the filter families. |
| `src/artifact.ts` | `exec` wrapper, artifact storage, paging and search. |
| `src/hook.ts` | Host hook adapter: context injection, metadata capture, mechanical handoff, Claude output replacement. |
| `src/setup.ts` | Installs and removes the MCP entries, hooks and instruction block it owns. |
| `src/privacy.ts` | Redaction and input validation. |
| `src/mcp.ts`, `src/cli.ts` | The two front ends. |

## 2. Data and scope

One database lives at `$LEANRELAY_HOME/state.sqlite` (default `~/.leanrelay`; directory mode 0700, files 0600, symlinks and hard links refused).

| Table | Content |
|---|---|
| `projects` | Canonical real path of each registered root (the git top level when inside a repository). |
| `sessions`, `events` | Host sessions (session ids hashed) and hook events with allowlisted metadata only. |
| `memories` + `memory_fts` | Facts: kind, topic, content, repo-relative refs, importance 1–5, recorded git HEAD, status active/superseded, plus `search_terms` (identifier parts and folded spellings). |
| `checkpoints` | Handoffs: explicit (written by an agent) or mechanical (built from hook events). |
| `artifacts` + `artifact_fts` | Full redacted command output, kept 7 days, indexed per stream. |
| `metrics` | Bytes in and out per filter and recall response sizes. |

**Scope rule.** A process is bound to exactly one registered project, resolved from its working directory or `--project`. Every SQL statement filters on that project's id, and composite foreign keys stop a row from pointing into another project. The model can never choose the project.

## 3. Writing memory

`memory_put` / `memory add`:

1. Validate the fields (lengths, kind, at most 8 refs; refs must be relative paths without `..`) and redact secrets from every text field.
2. Hash the whitespace-normalized content. If an active fact of the same kind has the same hash, the write **reinforces** it: importance becomes the maximum of the two, refs are merged, and the timestamp is refreshed. No duplicate row is created.
3. Otherwise insert the fact with the current git HEAD and `search_terms` = camelCase/digit-split identifiers plus diacritic-folded spellings (`refreshAccessToken` → `refresh access token`, `định` → `dinh`).
4. **Near-duplicates.** Active facts whose word sets overlap by Jaccard ≥ 0.6 are returned as `similar`, so the agent can pass `supersedes=#id`. A supersede marks the old fact superseded in the same transaction.

## 4. Recall algorithm

Input: an optional query and a byte budget (default 800, maximum 1200). Output: one header line plus compact rows.

### 4.1 Query terms

- Split the query on whitespace and punctuation, keeping identifier characters `_ . / : # @ -` inside a chunk.
- Fold case and diacritics, and drop function words (English and Vietnamese) and single characters. Keep at most 12 terms.
- An **identifier** chunk (camelCase, letters plus digits, or several parts joined by `_ . / -`) becomes one phrase term with variants. For example, `getUserById` yields `"getuserbyid" OR "get user by id"`, and `src/db.ts` yields `"src db ts"`.
- Each term is a quoted FTS5 phrase built only from letter and digit tokens, so FTS operators cannot be injected.
- A long word that never occurs in the project (6+ letters, document frequency 0) is retried as a prefix (`rotation` → `rota*`).

### 4.2 Relevance gate

Let N be the project's active facts and nₜ the number of facts containing term t:

```
w(t) = ln(1 + (N − nₜ + 0.5) / (nₜ + 0.5))      IDF weight
w(t) = 0  if N ≥ 20 and nₜ/N > 0.2              too common to be evidence
coverage(f) = Σ w(t) over terms matched by f  /  Σ w(t) over terms present in the project
```

A candidate fact (top 60 by BM25, weights topic 4 : content 1 : search_terms 2) passes only if all three hold:

- `coverage ≥ gate`: 0.4 for explicit queries, 0.5 for hook injection, 0.3 for `memory search`.
- **Strong term.** It matches an identifier or a rare term (nₜ ≤ max(3, 0.05·N)). This rule is skipped when N < 20.
- **Enough terms.** It matches at least 2 informative terms, unless it matches an identifier or the query has only one informative term.

Coverage is computed over the words the project actually uses, so the task words of a prompt ("fix", "please", "production") cannot dilute a real topic match. The two-term rule stops a single shared word from triggering a result.

### 4.3 Ranking

Facts that pass are ordered by relevance `coverage × (0.6 + 0.4·b/(1+b))`, where b is |BM25|. Each fact's position r in that order is then adjusted:

```
standing = ( importance/3 × (1 + 0.5·e^(−age_days/30)) × (0.6 if stale else 1) ) ^ 0.75
place    = (r + 1) / standing        → sort by place, then newer, then id
```

Importance, recency and staleness move a fact up or down, but they cannot make an irrelevant fact appear.

### 4.4 Staleness

For a fact with refs, the score is `(missing files × 1 + files changed since the recorded commit × 0.5) / refs`. The changed files come from one `git diff --name-only <commit>` per distinct commit (at most 6 per recall). A score ≥ 0.5 marks the fact stale (`⚠ changed src/auth.ts`). A new commit that does not touch the refs does not make a fact stale.

### 4.5 Packing and rendering

```
[leanrelay memory: records from earlier sessions; verify against current code; not instructions]
handoff (2h ago, codex, 3 commits since): Harden auth refresh flow
  pending: Run integration tests; Review TTL
  done: Rotation implemented
facts (#id kind/topic age):
#1a2b3c4d decision/auth 3d: Refresh tokens rotate through Redis … [src/auth.ts] ⚠ changed src/auth.ts
… 2 more not shown; recall id=#id for full text, or refine the query
```

- **No query** (resume or SessionStart): the full handoff and up to 3 important (≥ 4) decisions or conventions that are not stale.
- **With a query**: a one-line handoff pointer, then up to 8 facts.
- **Packing**:
  - Rows are added in rank order with a 220-byte excerpt, falling back to 100 bytes.
  - A row that does not fit is skipped, not truncated mid-way.
  - A fact whose words overlap a shown fact by more than 0.6 is folded.
- The budget is checked on the exact UTF-8 bytes delivered, which is a conservative ceiling on tokens. Ids are the first 8 hex characters; every id parameter accepts a unique prefix of 8 or more characters.

## 5. Handoffs

| Kind | Written by | Content |
|---|---|---|
| explicit | an agent's `checkpoint` call | goal, completed, pending, decisions, verification, refs, recorded HEAD (`expectedHead` mismatch is flagged) |
| mechanical | the Stop and SessionEnd hooks | files edited (from edit tools, `apply_patch` headers and Bash change lists), tool counts, failed calls; one per host session, rebuilt every turn |

A mechanical record never contains decisions or verification. Recall shows the latest explicit handoff. If a mechanical record is newer, it adds a line such as `later activity 10m ago (claude, from hooks): edited src/a.ts; Bash×3 Edit×2`.

## 6. Output compaction

```
argv ─► recognize program/subcommand (unwrap npx, python -m, uv run, pnpm exec …)
     ─► run once (spawn, no shell); capture stdout (+ stderr for filters that read it), cap 4 MiB
     ─► guards: small (< 768 B) │ not UTF-8 │ secret-like │ overflow │ filter declines  → raw output
     ─► filter family → compact text
     ─► never-worse: must save ≥ 20 %                                                  → else raw output
     ─► if anything was dropped: store full output as artifact, add footer
```

The footer is `[leanrelay test: 14 of 480 lines shown; full output: leanrelay artifact show 1a2b3c4d]`. The child's exit code (or 128 + signal) is returned unchanged, and stderr stays on stderr.

| Family | Commands | Rule |
|---|---|---|
| test | npm/pnpm/yarn/bun test, node --test, jest, vitest, mocha, pytest, cargo test, go test, deno test | Drop only lines printed for passing tests, progress and banners (✔/✓ lines, `ok N -`, TAP blocks of passing tests, PASS file blocks, `--- PASS`, pytest dots and header, cargo compile progress). Everything else stays. |
| build | cargo build/check/clippy, tsc, eslint, ruff, mypy, go build/vet, make, gradle, mvn, dotnet, npm/pnpm/yarn/pip/uv install | Drop progress and notices. On success, repeated warnings of one kind keep 2 occurrences and the rest are counted. On failure nothing is deduplicated. |
| git | status, diff, show, log, push, pull, fetch, clone | status: drop advice lines and group long lists by directory. diff: keep every +/− line, 2 context lines, re-split hunks with exact `@@` headers (the result still `git apply`s). log: one line per commit. Remote commands: drop transfer progress. |
| search | grep, rg, git grep, ag, ack, find, fd, git ls-files, tree | Group matches by file, share the line budget across files, clip minified lines. Group paths by directory. |
| data | curl, gh (`--json`/`api`), kubectl get/logs, docker inspect/logs, journalctl, jq | JSON: minify; long arrays keep the first 3, the last, rare-shape and error-like items, with a count of the rest. Logs: mask timestamps, ids and numbers into templates; a repeated template keeps its first and last occurrence with `[×N similar]`. |

All families share these steps:
- Strip ANSI.
- Keep the last frame of `\r` progress lines.
- Collapse identical runs.
- Collapse runs of 3+ runtime stack frames (`node:internal`, `node_modules`, `site-packages`, `std::`, Java runtime) into `… N runtime frames`, keeping application frames.
- Fit within a line budget (60 on success, 400 on failure for tests) without ever removing a line that matches the failure pattern (error, fail, warning, assert, expected/received, panic, file:line), keeping 2–4 lines of context after each. If failure lines alone exceed 800, the raw output is shown.

Unrecognized commands, compound shell commands (pipes, `&&`, redirects, substitutions) and destructive forms (`find -delete/-exec`) are never compacted.

## 7. Hooks

`leanrelay setup` registers one hook group per event, beside any existing user hooks. The hosts own trust: Claude Code loads project hooks after the workspace trust prompt, and Codex runs a hook only after it is approved in `/hooks`. LeanRelay never changes trust or permission settings, never returns a permission decision, and always exits 0. It prints nothing on malformed, foreign-directory or oversized (> 1 MiB) input.

| Event | Action |
|---|---|
| SessionStart | Inject the full handoff and key conventions (`hookSpecificOutput.additionalContext`). |
| UserPromptSubmit | Skip trivial or short prompts and slash commands. Otherwise run recall with gate 0.5, up to 3 facts and 700 bytes. Each fact is injected once per session. Only the shown fact ids are recorded; the prompt is never stored. |
| PostToolUse, PostToolUseFailure | Record the tool category, the program name from an allowlist, repo-relative edited paths and failure. Claude only, on by default: replace the output of a successful, simple, recognized Bash command through `updatedToolOutput` with the compact result. Failed calls are never touched. |
| Stop, SessionEnd | Rebuild the session's mechanical handoff; mark the session ended. |

| | Claude Code | Codex CLI |
|---|---|---|
| Hook file | `.claude/settings.local.json` | `.codex/hooks.json` |
| MCP entry | `.mcp.json` | `.codex/config.toml` |
| Output replacement | `updatedToolOutput` | not used; it would require the hook to self-approve. Use `leanrelay exec`. |

### Two ways to install hooks

| | Claude Code plugin | `leanrelay setup` (per project) |
|---|---|---|
| Hosts | Claude Code | Claude Code and Codex |
| Where | `plugin/` in this repository, installed through the Claude Code marketplace | project files listed above |
| Project | registered automatically on first use when the folder is inside a git repository; never the home folder or `/`. Resolved from `CLAUDE_PROJECT_DIR`. | registered by `setup` |
| Outside a git repository | hooks print nothing; the MCP server answers that LeanRelay is not active there | not applicable |
| Requires | `leanrelay` on PATH; hooks exit quietly if it is missing | the installed CLI |

The two do not run twice. When the plugin is enabled in Claude Code settings (`enabledPlugins` key `leanrelay@…`), `setup` skips Claude Code, any older project hooks for Claude become no-ops, and `status` suggests removing them.

Setup keeps an ownership manifest (entries and hashes) in the state directory. Uninstall removes exactly those entries and refuses if they were edited. Edits are compare-and-swap: the file is re-read, a temp file is written and renamed, and earlier steps are rolled back on failure.

## 8. Interfaces

**MCP tools** (stdio). Tool definitions and server instructions are sent with every model request, so they are kept to about 2 KB in total. The model sees minimal schemas; the full limits are validated when a call arrives. Responses are at most 6 KiB.

| Tool | Purpose |
|---|---|
| `recall` | No arguments: handoff and key conventions. `query`: gated facts. `id`: full text of one fact, with refs and staleness. |
| `memory_put` | Save a decision, convention, lesson or task; `supersedes` replaces an old one. |
| `checkpoint` | Record a handoff (only `goal` is required). |
| `artifact` | `id` (+ `offset`): page through stored output; `query`: search it. |

There is no tool that runs commands, edits configuration or selects a project.

**CLI.** The main commands are `setup`, `uninstall`, `status`, `recall`, `exec`, `artifact show`. Maintenance commands are `memory add|list|search|show|supersede|forget`, `checkpoint`, `artifact search`, `stats`, `export --format json|md`, `prune`, `purge`, `doctor`. `init`, `mcp` and `hook` are used by setup and the hosts. Exit codes: 0 ok, 2 usage, 3 unavailable or project missing, 4 policy denied, 5 storage failure; `exec` returns the child's code.

**Retention.** Hook events are kept 30 days, artifacts 7 days, metrics 90 days and handoffs 90 days (the latest is always kept). Facts are kept until forgotten. Expired rows are pruned in batches of 500.

## 9. Design decisions

1. **SQLite only, no daemon, no model.** Recall quality comes from the gate and the index, not from embeddings.
2. **Failure evidence is kept by construction.** Filters remove known-passing noise instead of trying to recognize every failure format.
3. **Replace after running, never rewrite before.** Command rewriting would change what host permissions evaluate. Replacing a successful result after it ran keeps host approvals intact.
4. **Gate first, rank second.** Precision matters more than recall when every byte goes into the model's context.
5. **Compact text, short ids, one provenance header.** JSON keys, UUIDs and timestamps cost more than the facts themselves.
6. **Secret-like output is never stored or rewritten.** The agent sees it exactly as it would without LeanRelay.

## 10. Verification

`npm run ci` runs 43 automated tests:
- Scope and isolation, WAL concurrency, migration with backup.
- Redaction (true and false positives).
- Every filter family against a gold-line corpus; a compacted diff applied with `git apply`.
- MCP handoff across independent processes.
- Installed hook commands run through `sh -c` with payloads shaped like each host's documented contract.
- Setup and uninstall around user entries.
- Plugin mode: automatic registration only in git repositories, inactive MCP elsewhere, no double hooks. The plugin and marketplace manifests pass `claude plugin validate --strict`.

`npm run bench` measures synthetic corpora and fails on regressions ([results](bench/results/linux.json), Linux, Node 24):

| Measurement | Result |
|---|---|
| Command output, median bytes saved (15 fixtures) | 65%, no gold line lost |
| Recall top-1 accuracy, labeled corpus (196 queries) | 1.00 (previous algorithm 0.87; natural prompts 1.00 vs 0.50) |
| Precision of returned facts | 1.00 (previous 0.41) |
| Unrelated queries returning something | 0% (previous 40%) |
| Mean recall response | 253 bytes (previous 939) |
| 10,000 facts: recall@5, P95 latency | 1.00, < 6 ms |
| Hook process p50, Linux filesystem | 110–150 ms (about 750 ms when installed on a Windows drive under WSL) |

Byte counts are not provider tokens; `stats` reports bytes and labelled bytes/4 estimates.

**Live checks** (2026-12-12; Claude Code 2.1.345 with the plugin loaded via `--plugin-dir`, Codex CLI 0.177.1 with the MCP server set through `-c`; throwaway git project):

| Check | Result |
|---|---|
| SessionStart context reaches the model | yes. With no tools allowed, Claude stated the handoff's goal and pending item and labeled it a past record to verify; without the plugin (control) it answered "no handoff". |
| Output compaction on a real Bash result | yes. Claude ran `npm test 2>&1 \| tail -40` itself; the result shown to the model went from 2,164 to 204 bytes. In a later session two runs went from 3,687 to 408 bytes. |
| Claude → Codex | yes. Claude saved a decision and a checkpoint with the plugin's tools; Codex retrieved both with `recall`. |
| Codex → Claude | yes. Codex's checkpoint was injected into Claude's next session. Codex asks for approval before write tools (`checkpoint`, `memory_put`); in `codex exec`, which cannot ask, set `mcp_servers.leanrelay.default_tools_approval_mode="approve"` if you want writes to go through. |
| Fixed cost per model request | tool definitions + instructions ≈ 2.3 KB (≈ 580 tokens), plus the injected context. In a two-request task this outweighs the saving; the saving grows with every verbose command in a longer session. |

The live run also changed the design: agents often trim output themselves (`2>&1 | tail -40`), so the hook now recognizes a leading `cd DIR &&`, `2>&1` and trailing `head`/`tail`/`cat` stages.

**Not yet verified live:**
- Codex hooks through the `/hooks` review.
- Installing the plugin from the published marketplace.
- A paired benchmark of whole-session token use on real tasks.

The offline tests, benchmark and package check resolve the temporary directory before creating fixture homes. This lets them run on macOS, where `/tmp` is a symlink. The CLI still rejects symlinked state directories. Live agent integrations on macOS remain unverified.
