# Working on LeanRelay

Read [ARCHITECTURE.md](ARCHITECTURE.md) first. It is the single description of the system and its algorithms; keep it up to date when behavior changes.

## Commands

```sh
npm ci && npm run build
npm run ci            # typecheck, prettier, all tests
npm run bench         # benchmark; exits non-zero on a regression gate
npm run test:package  # offline install/uninstall of the packed tarball in a clean HOME
```

## Rules

- TypeScript strict, Node.js 24, built-in `node:sqlite`. Keep the runtime dependencies to the MCP SDK, zod and smol-toml.
- No network access, telemetry, model calls or background processes at runtime.
- Every SQL statement filters on the current project id. Never accept a project from the model.
- Redact before anything is stored. Output that looks secret is shown unchanged and never stored.
- `exec` runs the child once and returns its exit code or signal unchanged. Filters never drop a line that matches the failure pattern on a failing run, and never drop a changed diff line.
- Hooks always exit 0 and print nothing on bad input. Never change host trust or permissions.
- Tests use temporary HOME and LEANRELAY_HOME directories and never touch real agent configuration.
- Write original code only. Add a dependency only after checking that its license is permissive, and record it in NOTICE.
