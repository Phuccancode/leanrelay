#!/usr/bin/env node
import { parseArgs } from "node:util";
import { openSync, closeSync, readSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Failure, openStore, project, stateHome, VERSION } from "./store.js";
import { claudePluginEnabled } from "./setup.js";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { Memory } from "./memory.js";
import { config } from "./config.js";

const strings = [
  "root",
  "project",
  "kind",
  "topic",
  "file",
  "budget",
  "agents",
  "agent",
  "event",
  "stream",
  "offset",
  "limit",
  "out",
  "format",
  "since",
];
const flags = [
  "json",
  "version",
  "help",
  "stdin",
  "yes",
  "dry-run",
  "apply",
  "raw",
  "instructions",
  "force",
  "hooks",
  "compact",
  "compact-output",
  "auto",
];
const options = Object.fromEntries([
  ...strings.map((k) => [k, { type: "string" as const }]),
  ...flags.map((k) => [k, { type: "boolean" as const }]),
]);
function input(file?: string, max = 65536) {
  const fd = file ? openSync(file, "r") : 0,
    buf = Buffer.alloc(max + 1);
  let n = 0;
  try {
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (!got) break;
      n += got;
    }
  } finally {
    if (file) closeSync(fd);
  }
  if (n === buf.length) throw new Failure(2, "Input too large");
  return buf.toString("utf8", 0, n).trim();
}
/** A folder plugin mode may register on its own: inside a git repository, not home or /. */
function autoRegistrable(dir: string) {
  const git = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
    timeout: 2000,
  });
  const top = git.status === 0 ? git.stdout.trim() : "";
  return !!top && top !== "/" && top !== homedir();
}

const HELP = `LeanRelay: shared memory and compact command output for Claude Code and Codex.

Start here (inside your project):
  leanrelay setup               connect this project; shows the changes and asks before writing
  leanrelay uninstall           remove everything setup added

Everyday:
  leanrelay status              memory, hooks and the last handoff
  leanrelay recall [keywords]   latest handoff, or facts matching the keywords
  leanrelay exec -- <command>   run a command and get a compact result
  leanrelay artifact show <id>  read the full output behind a compact result

More: memory add|list|search|show|supersede|forget, checkpoint, artifact search,
stats, export, prune, purge, doctor, init, mcp, hook.
setup options: --agents claude,codex  --no-hooks  --no-compact-output
               --instructions  --dry-run  --yes`;

function output(data: unknown) {
  console.log(JSON.stringify({ ok: true, data, warnings: [] }));
}
async function main() {
  const { values, positionals: p } = parseArgs({
    allowPositionals: true,
    allowNegative: true,
    options,
  });
  const v = values as Record<string, string | boolean | undefined>;
  const str = (key: string) =>
    typeof v[key] === "string" ? String(v[key]) : undefined;
  if (v.version) return console.log(VERSION);
  const [cmd, sub, id] = p;
  if (v.help || !cmd) return console.log(HELP);
  if (
    (v.root && cmd !== "init") ||
    (v.project && v.root) ||
    ((v.apply || (v.yes && cmd !== "purge" && cmd !== "memory")) &&
      v["dry-run"])
  )
    throw new Failure(2, "Conflicting flags");
  if (
    ![
      "init",
      "status",
      "doctor",
      "hook",
      "setup",
      "uninstall",
      "exec",
      "artifact",
      "stats",
      "prune",
      "export",
      "purge",
      "mcp",
      "recall",
      "checkpoint",
      "memory",
    ].includes(cmd)
  )
    throw new Failure(2, "Unknown command");
  const allowed: Record<string, string[]> = {
    init: ["root"],
    status: [],
    doctor: [],
    hook: ["agent", "event", "compact", "auto"],
    setup: [
      "agents",
      "apply",
      "yes",
      "dry-run",
      "instructions",
      "hooks",
      "compact-output",
    ],
    uninstall: ["agents", "apply", "yes", "dry-run"],
    exec: ["raw"],
    artifact: ["limit", "stream", "offset"],
    stats: ["since"],
    prune: ["dry-run", "apply"],
    export: ["format", "out", "force"],
    purge: ["yes"],
    mcp: ["auto"],
    recall: ["budget"],
    checkpoint: ["file", "stdin"],
    memory: ["kind", "topic", "stdin", "yes", "offset", "limit"],
  };
  if (
    Object.keys(v).some(
      (k) => !["json", "project", ...allowed[cmd]].includes(k),
    )
  )
    throw new Failure(2, "Unsupported command flag");
  if (!["recall", "exec", "memory", "artifact"].includes(cmd) && p.length !== 1)
    throw new Failure(2, "Unexpected positional argument");
  if (
    cmd === "memory" &&
    !["search"].includes(sub) &&
    p.length !== (["show", "supersede", "forget"].includes(sub) ? 3 : 2)
  )
    throw new Failure(2, "Invalid memory arguments");
  if (cmd === "checkpoint" && ((v.file && v.stdin) || (!v.file && !v.stdin)))
    throw new Failure(2, "Select --stdin or --file");
  const sep = process.argv.indexOf("--", 2);
  if (cmd === "exec" && sep < 0)
    throw new Failure(2, "Use exec -- PROGRAM ARG...");
  const mask = process.umask();
  const db = (() => {
    try {
      return openStore();
    } catch (error) {
      if (
        cmd === "exec" &&
        error instanceof Error &&
        "code" in error &&
        error.code === "ERR_SQLITE_ERROR"
      )
        return null;
      throw error;
    } finally {
      process.umask(mask);
    }
  })();
  if (!db) {
    process.exitCode = await (
      await import("./artifact.js")
    ).execute(null, process.argv.slice(sep + 1), true, {
      enabled: false,
      ttlDays: 0,
      maxBytes: 0,
    });
    return;
  }
  let serving = false;
  try {
    if (cmd === "doctor")
      return output((await import("./doctor.js")).diagnose(db, str("project")));
    // Plugin mode (--auto): hooks and the MCP server enable themselves for the
    // git repository Claude Code has open, never for a home or root folder.
    const auto = v.auto === true && (cmd === "hook" || cmd === "mcp");
    const where = auto
      ? (process.env.CLAUDE_PROJECT_DIR ?? process.cwd())
      : (str("root") ?? str("project") ?? process.cwd());
    let proj;
    try {
      proj = project(
        db,
        where,
        cmd === "init" || cmd === "setup" || (auto && autoRegistrable(where)),
        !!(v.root ?? v.project),
      );
    } catch (error) {
      if (auto && cmd === "mcp") {
        await (await import("./mcp.js")).serve(null);
        serving = true;
        return;
      }
      throw error;
    }
    const cfg = config(stateHome());
    const memory = new Memory(
      db,
      String(proj.id),
      String(proj.root),
      cfg.recall.budget,
      cfg.recall.maxBudget,
    );
    if (
      cmd === "mcp" ||
      cmd === "checkpoint" ||
      (cmd === "memory" && ["add", "supersede"].includes(sub))
    ) {
      (await import("./maintenance.js")).prune(memory, true);
    }
    const memoryOutput = (data: unknown) => {
      memory.recordResponse(
        Buffer.byteLength(JSON.stringify({ ok: true, data, warnings: [] })) + 1,
      );
      return output(data);
    };
    if (cmd === "hook") {
      let reply = "";
      // Hooks written by setup stay quiet once the Claude Code plugin is on.
      if (
        !auto &&
        str("agent") === "claude" &&
        claudePluginEnabled(memory.root)
      )
        return;
      try {
        reply = (await import("./hook.js")).capture(
          db,
          memory,
          str("agent") ?? "",
          str("event") ?? "",
          // Tool results can be large; anything beyond 1 MiB is skipped.
          JSON.parse(input(undefined, 1048576)),
          { compact: v.compact === true, ttlDays: cfg.artifacts.ttlDays },
        );
      } catch {
        console.error("LeanRelay skipped hook event");
      }
      if (reply) process.stdout.write(reply + "\n");
      return;
    }
    if (cmd === "setup" || cmd === "uninstall") {
      const { setup, detectHosts } = await import("./setup.js");
      const remove = cmd === "uninstall";
      const agents = str("agents") ?? detectHosts(remove);
      const hooks = v.hooks !== false;
      const compact = hooks && v["compact-output"] !== false;
      const run = (apply: boolean) =>
        setup(
          memory,
          stateHome(),
          agents,
          remove,
          apply,
          v.instructions === true,
          hooks,
          compact,
        );
      const confirmed = v.apply === true || v.yes === true;
      const interactive =
        !confirmed &&
        !v["dry-run"] &&
        !v.json &&
        process.stdin.isTTY &&
        process.stdout.isTTY;
      if (!interactive) return output(run(confirmed && !v["dry-run"]));
      const plan = run(false);
      const hosts = agents.split(",");
      if (!plan.files.length) {
        console.log(
          remove
            ? "Nothing to remove for this project."
            : hosts.length === 1 &&
                hosts[0] === "claude" &&
                claudePluginEnabled(memory.root)
              ? "Claude Code already uses the LeanRelay plugin here; nothing to set up."
              : "Already set up: " + memory.root,
        );
        return;
      }
      // Only files in the project matter to the user; LeanRelay's own
      // ownership records live in its private state directory.
      const visible = plan.files.filter(
        (f) => !f.startsWith(stateHome() + "/"),
      );
      console.log(
        (remove
          ? "LeanRelay will remove its entries from:"
          : "LeanRelay will connect " +
            memory.root +
            " to " +
            hosts.join(" and ") +
            " by writing:") +
          "\n" +
          visible
            .map((f) => "  " + f.replace(memory.root + "/", ""))
            .join("\n"),
      );
      const { createInterface } = await import("node:readline/promises");
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      const answer = (await rl.question("Apply these changes? [y/N] ")).trim();
      rl.close();
      if (!/^y(es)?$/i.test(answer)) {
        console.log("No changes made.");
        return;
      }
      run(true);
      if (remove) {
        console.log(
          "Removed. Your memory stays in " +
            stateHome() +
            " (delete it with: leanrelay purge --project " +
            memory.root +
            " --yes).",
        );
        return;
      }
      const lines = ["Done."];
      if (hosts.includes("claude"))
        lines.push(
          "  Claude Code: open this folder and accept the trust prompt once." +
            (hooks ? "" : " (hooks off)"),
        );
      if (hosts.includes("codex"))
        lines.push(
          "  Codex: trust this folder, then run /hooks once and approve the LeanRelay hooks." +
            (hooks ? "" : " (hooks off)"),
        );
      lines.push("Then work as usual. Undo anytime with: leanrelay uninstall");
      console.log(lines.join("\n"));
      return;
    }
    if (cmd === "exec") {
      process.exitCode = await (
        await import("./artifact.js")
      ).execute(
        memory,
        process.argv.slice(sep + 1),
        v.raw === true,
        cfg.artifacts,
      );
      return;
    }
    if (cmd === "artifact") {
      const a = await import("./artifact.js");
      if (sub === "search")
        return memoryOutput(
          a.find(memory, a.search.parse({ query: p.slice(2).join(" ") })),
        );
      if (sub === "show")
        return memoryOutput(
          a.readArtifact(
            memory,
            a.slice.parse({
              id,
              stream: str("stream") ?? "stdout",
              offset: Number(v.offset ?? 0),
              limit: Number(v.limit ?? 1024),
            }),
          ),
        );
    }
    if (["stats", "prune", "export", "purge"].includes(cmd)) {
      const a = await import("./maintenance.js");
      if (cmd === "stats") return output(a.stats(memory, str("since") ?? "7d"));
      if (cmd === "prune")
        return output(a.prune(memory, v.apply === true && !v["dry-run"]));
      if (cmd === "export")
        return output(
          a.exportProject(
            memory,
            str("out") ?? "",
            str("format") ?? "json",
            v.force === true,
            stateHome(),
          ),
        );
      if (!v.yes || !v.project)
        throw new Failure(4, "Purge requires --project ROOT --yes");
      return output(a.purge(memory));
    }
    if (cmd === "init") return output(proj);
    if (cmd === "status") {
      const count = (sql: string) =>
        Number(db.prepare(sql).get(memory.pid)?.n ?? 0);
      const last = memory.latest();
      const home = stateHome();
      const installed = (host: string, what: string) =>
        existsSync(join(home, "install-" + memory.pid + "-" + host + what));
      const hosts = Object.fromEntries(
        ["claude", "codex"].map((h) => [
          h,
          {
            mcp: installed(h, ".json"),
            hooks: installed(h, ".hooks.json"),
            instructions: installed(h, ".json.instructions"),
          },
        ]),
      );
      const warnings: string[] = [];
      const plugin = claudePluginEnabled(memory.root);
      if (plugin && (hosts.claude.mcp || hosts.claude.hooks))
        warnings.push(
          "The Claude Code plugin is on; remove the duplicate project entries with: leanrelay uninstall --agents claude",
        );
      if (!plugin && !hosts.claude.mcp && !hosts.codex.mcp)
        warnings.push(
          "No host registered; run setup --agents claude,codex --dry-run",
        );
      return output({
        ...proj,
        lastCheckpoint: last?.id ?? null,
        lastHandoff: last
          ? {
              id: String(last.id).slice(0, 8),
              kind: last.kind,
              at: last.created_at,
              goal: JSON.parse(String(last.body_json)).goal,
            }
          : null,
        memories: {
          active: count(
            "SELECT count(*) n FROM memories WHERE project_id=? AND status='active'",
          ),
          superseded: count(
            "SELECT count(*) n FROM memories WHERE project_id=? AND status<>'active'",
          ),
        },
        artifacts: count("SELECT count(*) n FROM artifacts WHERE project_id=?"),
        hosts,
        features: {
          recall: "FTS5 with relevance gate",
          exec: "builtin filters: test, git, build, search, data",
          hooks: plugin ? "Claude Code plugin" : "setup (on by default)",
          outputCompaction:
            "explicit exec; Claude PostToolUse with --compact-output",
        },
        warnings,
      });
    }
    if (cmd === "mcp") {
      await (await import("./mcp.js")).serve(memory);
      serving = true;
      return;
    }
    if (cmd === "recall") {
      const r = memory.recall({
        query: p.slice(1).join(" "),
        budget: v.budget ? Number(v.budget) : undefined,
      });
      if (v.json) return memoryOutput(r);
      // Plain text is what an agent reads from a shell; it is the budgeted rendering.
      memory.recordResponse(Buffer.byteLength(r.text));
      process.stdout.write(r.text || "(no relevant records)\n");
      return;
    }
    if (cmd === "checkpoint")
      return memoryOutput(memory.checkpoint(JSON.parse(input(str("file")))));
    if (cmd === "memory") {
      if (sub === "list") {
        const limit = Number(v.limit ?? 20),
          offset = Number(v.offset ?? 0);
        if (
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > 20 ||
          !Number.isSafeInteger(offset) ||
          offset < 0
        )
          throw new Failure(2, "Invalid page");

        return memoryOutput(
          db
            .prepare(
              "SELECT id,kind,topic,status,updated_at FROM memories WHERE project_id=? ORDER BY updated_at DESC,id LIMIT ? OFFSET ?",
            )
            .all(memory.pid, limit, offset),
        );
      }
      if (sub === "search")
        return memoryOutput(
          memory.recall(
            { query: p.slice(2).join(" ") },
            { checkpoint: false, gate: 0.3 },
          ),
        );
      if (sub === "show") return memoryOutput(memory.get(id));
      if (sub === "add")
        return memoryOutput(
          memory.put({ kind: v.kind, topic: v.topic, content: input() }),
        );
      if (sub === "supersede") {
        const old = memory.get(id);
        return memoryOutput(
          memory.put(
            {
              kind: old.kind,
              topic: old.topic,
              refs: old.refs,
              importance: old.importance,
              content: input(),
            },
            memory.resolve(id),
          ),
        );
      }
      if (sub === "forget" && v.yes)
        return memoryOutput({
          deleted: db
            .prepare("DELETE FROM memories WHERE project_id=? AND id=?")
            .run(memory.pid, memory.resolve(id)).changes,
        });
    }
    throw new Failure(2, "Invalid command or arguments");
  } finally {
    if (!serving) db.close();
  }
}
main().catch((error) => {
  if (process.argv[2] === "hook") {
    console.error("LeanRelay skipped hook event");
    return;
  }
  const validation =
    error?.name === "ZodError" ||
    error instanceof SyntaxError ||
    String(error?.code).startsWith("ERR_PARSE_ARGS");
  const failure =
    error instanceof Failure
      ? error
      : new Failure(
          validation ? 2 : 5,
          validation ? "Invalid arguments" : "State operation failed",
        );
  console.error(
    JSON.stringify({
      ok: false,
      data: null,
      warnings: [],
      error: { code: failure.code, message: failure.message },
    }),
  );
  process.exitCode = failure.code;
});
