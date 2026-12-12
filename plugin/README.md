# LeanRelay plugin for Claude Code

Gives every git project you open in Claude Code a shared, local memory and compact command output:

- At session start: the last handoff and the project's key conventions.
- On each prompt: only the stored facts that match it, or nothing.
- Successful test, build, git, search and log output is compacted; every failure line is kept, and the full text stays one command away.
- After each turn: which files were edited and which commands failed, for the next session (in Claude Code or Codex).

It needs the `leanrelay` command on your PATH (Node.js 24):

```sh
npm install -g leanrelay
```

Then, in Claude Code:

```
/plugin marketplace add phuccancode/leanrelay
/plugin install leanrelay@leanrelay
```

Everything stays in `~/.leanrelay` on your machine: no API key, no network, no telemetry. For Codex, run `leanrelay setup` in a project. More: https://github.com/phuccancode/leanrelay
