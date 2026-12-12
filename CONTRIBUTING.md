# Contributing to LeanRelay

Thanks for helping. Bug reports with a reproduction, sample outputs for new command filters, and pull requests are all welcome.

```sh
npm ci && npm run build
npm run ci      # types, formatting and all tests; must pass
npm run bench   # must stay within its regression gates
```

- Read [ARCHITECTURE.md](ARCHITECTURE.md) first, and update it when behavior changes.
- **A new command filter** needs:
  - a synthetic fixture in `bench/fixtures.mjs`, with the `gold` lines that must survive;
  - a failing-run example.
  - The filter may drop only lines that a passing run prints, plus progress noise.
- **Keep the guarantees in [AGENTS.md](AGENTS.md):**
  - no network access or telemetry;
  - every query is scoped to one project;
  - redact before storing;
  - exit codes unchanged;
  - hooks fail open.
- Keep pull requests small, with a test for each behavior change.

Security issues: see [SECURITY.md](SECURITY.md) and report them privately.
