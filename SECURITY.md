# Security and privacy

## What LeanRelay stores

One SQLite database in `$LEANRELAY_HOME` (default `~/.leanrelay`). The directory has mode 0700 and its files 0600; symlinks, hard links and files owned by another user are refused. The database holds:

- Facts and handoffs written by agents.
- Hook metadata: hashed session ids, tool category, program name from an allowlist, repo-relative paths, failure flags.
- Command output that was compacted, kept for 7 days.

It never stores prompts, raw transcripts, environment variables or output that looks like it contains a secret. Data is not encrypted at rest; use full-disk encryption.

## What it never does

- It makes no network connections, no model calls and sends no telemetry, and it needs no API key.
- It exposes no tool that runs commands, edits configuration or chooses a project. The MCP server is bound to one registered project, and every query is scoped to it.
- It never changes host trust, approval or permission settings, and its hooks never return a permission decision.
- It never runs a command twice and never changes a command's exit code.

## Redaction

Text is redacted before it is stored, indexed, logged or exported. The redactor covers:

- Private key blocks, provider token formats and JWTs.
- Webhook URLs, Authorization headers and cookies.
- Credentials in URLs and connection strings.
- Secrets on command lines (`--password`, `-p…`, `-u user:pass`, `login -p`).
- `.netrc` entries.
- Assignments whose key names a secret, for example `DB_PASSWORD_PROD=`, `dbPassword:` or `SECRET_KEY=`. References such as `${VAR}` and `process.env.X` are left alone.

Redaction is best effort. That is why `exec` and the hooks show secret-like output to the agent unchanged and do not store it at all.

## Which projects are recorded

- **`leanrelay setup` installs:** only projects where you ran setup.
- **The Claude Code plugin:** any project you open in Claude Code that is inside a git repository. It never records your home folder or `/`, and it records nothing for folders outside a git repository.
- **Removing a project:** `leanrelay purge --project ROOT --yes` deletes it and everything linked to it. Disabling the plugin stops recording.

## Trust boundaries

Stored memory is historical evidence written by earlier sessions, possibly from a hostile repository or tool output. It is always delivered with a header saying so. It is never treated as instructions, and the agent is told to verify it against the code. Another process running as the same OS user can read the database; LeanRelay does not defend against that.

## Removing data

- `leanrelay memory forget ID --yes`: delete one fact.
- `leanrelay purge --project ROOT --yes`: delete a project and everything linked to it.
- `leanrelay prune --apply`: delete expired rows.

Deleted rows may survive in SQLite free pages, backups or SSD blocks until they are overwritten.

## Reporting a vulnerability

Please report security issues privately through GitHub's "Report a vulnerability" button on the repository's Security tab, not in a public issue. Include the version (`leanrelay --version`), the steps to reproduce and the impact.
