// Host hook adapter for Claude Code and Codex CLI. Contracts follow the
// official hook references (see docs/compatibility.md); live behavior is
// verified separately. Every path fails open: on any problem the hook prints
// nothing and exits 0, so the host continues normally.
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { atomic, type Memory } from "./memory.js";
import { redact } from "./privacy.js";
import { select } from "./filters/index.js";
import { compactAndStore } from "./artifact.js";

const KINDS: Record<string, string> = {
  SessionStart: "start",
  UserPromptSubmit: "prompt",
  PostToolUse: "tool_result",
  PostToolUseFailure: "tool_result",
  Stop: "stop",
  SessionEnd: "end",
};
const EDIT_TOOLS = new Set([
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "apply_patch",
]);
// Program names recorded as command categories; anything else is "other".
const PROGRAMS = new Set(
  "git npm pnpm yarn bun node npx deno python python3 pytest pip uv cargo rustc go make cmake docker kubectl tsc eslint prettier ruff mypy jest vitest rg grep find ls cat sed awk curl gh terraform mvn gradle dotnet".split(
    " ",
  ),
);
const TRIVIAL =
  /^(?:y|yes|n|no|ok|okay|k|sure|thanks?|thank you|continue|go on|go ahead|proceed|next|done|retry|again|làm tiếp|tiếp|tiếp tục|ừ|đúng|được|cảm ơn|ok luôn)[.!\s]*$/i;

const digest = (v: string) => createHash("sha256").update(v).digest("hex");

/** Split a simple shell command into argv; null for anything needing a shell. */
export function shellWords(command: string): string[] | null {
  if (command.length > 2000) return null;
  const out: string[] = [];
  let word = "",
    started = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      word += command.slice(i + 1, end);
      started = true;
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === "$" || command[j] === "`") return null;
        if (command[j] === "\\") {
          j++;
          if (j >= command.length) return null;
        }
        word += command[j];
      }
      if (j >= command.length) return null;
      started = true;
      i = j;
    } else if (c === "\\") {
      if (i + 1 >= command.length || command[i + 1] === "\n") return null;
      word += command[++i];
      started = true;
    } else if (/\s/.test(c)) {
      if (c === "\n") return null;
      if (started) out.push(word);
      word = "";
      started = false;
    } else if ("|&;<>()$`{}".includes(c)) return null;
    else {
      word += c;
      started = true;
    }
  }
  if (started) out.push(word);
  // Leading VAR=value assignments change the environment; leave those alone.
  if (!out.length || /^[A-Za-z_][A-Za-z0-9_]*=/.test(out[0])) return null;
  return out;
}

function inside(root: string, path: string) {
  const abs = isAbsolute(path) ? path : resolve(root, path);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.length > 256)
    return null;
  return redact(rel.split("\\").join("/"));
}

/** Repo-relative paths touched by an edit tool call, from either host's shape. */
function editedPaths(
  root: string,
  tool: string,
  input: Record<string, unknown>,
) {
  const paths: string[] = [];
  for (const key of ["file_path", "filePath", "notebook_path", "path"]) {
    const v = input[key];
    if (typeof v === "string") paths.push(v);
  }
  // Codex apply_patch carries a patch body with per-file headers.
  if (tool === "apply_patch") {
    const body = String(input.command ?? input.patch ?? input.input ?? "");
    for (const m of body.matchAll(
      /^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm,
    ))
      paths.push(m[1].trim());
    for (const m of body.matchAll(/^\*\*\* Move to: (.+)$/gm))
      paths.push(m[1].trim());
  }
  return [
    ...new Set(
      paths.map((p) => inside(root, p)).filter((p): p is string => !!p),
    ),
  ].slice(0, 10);
}

// Pipeline stages that only choose which part of the output is shown.
const VIEWERS = new Set(["head", "tail", "cat"]);

/**
 * The command whose output a Bash call shows, for the forms agents commonly
 * write: optional leading `cd DIR &&`, the command, optional `2>&1`, then
 * only output-viewing stages (`| tail -40`, `| head -n 50`, `| cat`).
 * Anything else that needs a shell (other redirects, `;`, `||`, several real
 * commands, substitutions) returns null and is left untouched.
 */
export function producingCommand(command: string): string[] | null {
  if (
    command.length > 2000 ||
    /[;`$<>(){}\n]/.test(command.replace(/\s2>&1(?=\s|\||$)/g, " "))
  )
    return null;
  let rest = command.replace(/\s2>&1(?=\s|\||$)/g, " ");
  // Leading "cd DIR &&" prefixes.
  for (;;) {
    const m = /^\s*cd\s+("[^"]*"|'[^']*'|[^\s&|]+)\s*&&\s*/.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
  }
  if (rest.includes("&") || rest.includes("||")) return null;
  const stages = rest.split("|");
  const argv = shellWords(stages[0]);
  if (!argv) return null;
  for (const stage of stages.slice(1)) {
    const view = shellWords(stage);
    if (
      !view ||
      !VIEWERS.has(view[0]) ||
      view
        .slice(1)
        .some((a) => !/^(?:-n|-c|-\d+|\d+|-n\d+|--lines=\d+|-[qv])$/.test(a))
    )
      return null;
  }
  return argv;
}

interface Context {
  db: DatabaseSync;
  memory: Memory;
  agent: string;
  event: string;
  raw: Record<string, unknown>;
  session: string;
  compact: boolean;
  ttlDays: number;
}

function record(
  c: Context,
  kind: string,
  metadata: Record<string, unknown>,
  hostId?: string,
) {
  const key = digest(
    JSON.stringify([c.agent, c.session, kind, hostId ?? null, metadata]),
  );
  return atomic(c.db, () => {
    const now = new Date().toISOString();
    c.db
      .prepare(
        "INSERT OR IGNORE INTO sessions(id,project_id,host,native_id,started_at) VALUES(?,?,?,?,?)",
      )
      .run(randomUUID(), c.memory.pid, c.agent, c.session, now);
    const session = String(
      c.db
        .prepare(
          "SELECT id FROM sessions WHERE project_id=? AND host=? AND native_id=?",
        )
        .get(c.memory.pid, c.agent, c.session)!.id,
    );
    const added = c.db
      .prepare("INSERT OR IGNORE INTO events VALUES(?,?,?,?,?,?,?)")
      .run(
        randomUUID(),
        c.memory.pid,
        session,
        key,
        kind,
        now,
        JSON.stringify(metadata),
      ).changes;
    return { session, added: added > 0, now };
  });
}

/** Rebuild the deterministic activity summary of one host session. */
function summarize(c: Context, session: string, now: string) {
  const events = c.db
    .prepare(
      "SELECT payload_json FROM events WHERE project_id=? AND session_id=? AND kind='tool_result' ORDER BY at DESC LIMIT 500",
    )
    .all(c.memory.pid, session)
    .map((r) => JSON.parse(String(r.payload_json)) as Record<string, unknown>);
  if (!events.length) return;
  const files: string[] = [],
    tools: Record<string, number> = {};
  let failures = 0;
  for (const e of events) {
    const tool = String(e.tool ?? "other");
    tools[tool] = (tools[tool] ?? 0) + 1;
    if (e.failed === true) failures++;
    for (const p of (e.paths as string[] | undefined) ?? [])
      if (!files.includes(p)) files.push(p);
  }
  // Never invents decisions or verification: only observed activity.
  const body = {
    goal:
      "Session activity recorded by " +
      c.agent +
      " hooks (no agent-written handoff)",
    completed: [],
    pending: [],
    decisions: [],
    verification: [],
    refs: files.slice(0, 10),
    files: files.slice(0, 20),
    tools,
    failures,
  };
  atomic(c.db, () => {
    c.db
      .prepare(
        "DELETE FROM checkpoints WHERE project_id=? AND session_id=? AND kind='mechanical'",
      )
      .run(c.memory.pid, session);
    c.db
      .prepare("INSERT INTO checkpoints VALUES(?,?,?,'mechanical',?,?,?)")
      .run(
        randomUUID(),
        c.memory.pid,
        session,
        JSON.stringify(body),
        c.memory.head(),
        now,
      );
  });
}

function inject(event: string, text: string) {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: event, additionalContext: text },
  });
}

/** Compact a successful Claude Bash result in place (opt-in). */
function compactBash(c: Context) {
  const input = c.raw.tool_input as Record<string, unknown> | undefined;
  const response = c.raw.tool_response as Record<string, unknown> | undefined;
  if (
    c.agent !== "claude" ||
    c.event !== "PostToolUse" ||
    c.raw.tool_name !== "Bash" ||
    !input ||
    input.run_in_background === true ||
    typeof input.command !== "string" ||
    !response ||
    typeof response !== "object" ||
    typeof response.stdout !== "string" ||
    response.interrupted === true ||
    response.isImage === true
  )
    return null;
  const argv = producingCommand(input.command);
  if (!argv) return null;
  const chosen = select(argv);
  if (!chosen) return null;
  const stderr = typeof response.stderr === "string" ? response.stderr : "";
  // A filter that does not read stderr leaves it untouched.
  const shown = compactAndStore(
    c.memory,
    chosen,
    argv,
    response.stdout,
    chosen.filter.stderr ? stderr : "",
    0,
    { ttlDays: c.ttlDays },
  );
  if (!shown) return null;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      updatedToolOutput: {
        ...response,
        stdout: shown.stdout,
        stderr: chosen.filter.stderr ? shown.stderr : stderr,
        interrupted: false,
        isImage: false,
      },
    },
  });
}

/**
 * Handle one hook event. Returns the text to print on stdout (possibly empty).
 * Malformed, foreign or unsupported payloads are ignored.
 */
export function capture(
  db: DatabaseSync,
  memory: Memory,
  agent: string,
  event: string,
  value: unknown,
  options: { compact?: boolean; ttlDays?: number } = {},
): string {
  if (
    !["claude", "codex"].includes(agent) ||
    !Object.hasOwn(KINDS, event) ||
    !value ||
    typeof value !== "object"
  )
    return "";
  const raw = value as Record<string, unknown>;
  const cwd = typeof raw.cwd === "string" ? raw.cwd : "";
  if (
    raw.hook_event_name !== event ||
    !cwd ||
    (cwd !== memory.root &&
      !cwd.startsWith(memory.root.replace(/\/$/, "") + "/")) ||
    typeof raw.session_id !== "string" ||
    !raw.session_id ||
    raw.session_id.length > 256 ||
    // Subagent events belong to their parent session's flow.
    (typeof raw.agent_id === "string" &&
      event !== "PostToolUse" &&
      event !== "PostToolUseFailure")
  )
    return "";
  db.exec("PRAGMA busy_timeout=100");
  const c: Context = {
    db,
    memory,
    agent,
    event,
    raw,
    session: digest(raw.session_id),
    compact: !!options.compact,
    ttlDays: options.ttlDays ?? 7,
  };
  const kind = KINDS[event];
  if (event === "SessionStart") {
    record(c, kind, {
      source: typeof raw.source === "string" ? raw.source.slice(0, 16) : "",
    });
    const text = memory.recall({ budget: 1200 }).text;
    return text ? inject(event, text) : "";
  }
  if (event === "UserPromptSubmit") {
    const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
    // Short acknowledgements and slash commands carry no topic.
    if (prompt.length < 16 || TRIVIAL.test(prompt) || prompt.startsWith("/"))
      return "";
    const shown = new Set<string>();
    for (const r of db
      .prepare(
        "SELECT e.payload_json FROM events e JOIN sessions s ON s.id=e.session_id WHERE e.project_id=? AND s.native_id=? AND e.kind='prompt'",
      )
      .all(memory.pid, c.session))
      for (const id of (JSON.parse(String(r.payload_json))
        .injected as string[]) ?? [])
        shown.add(id);
    const r = memory.recall(
      { query: prompt.slice(0, 512), budget: 700 },
      { gate: 0.5, facts: 3, checkpoint: false, exclude: shown },
    );
    if (!r.items.length) return "";
    // Only record which facts were shown; the prompt itself is never stored.
    record(
      c,
      kind,
      { injected: r.items.map((i) => i.id) },
      typeof raw.prompt_id === "string" ? raw.prompt_id : undefined,
    );
    return inject(event, r.text);
  }
  if (kind === "tool_result") {
    const tool = String(raw.tool_name ?? "");
    const input = (
      raw.tool_input && typeof raw.tool_input === "object" ? raw.tool_input : {}
    ) as Record<string, unknown>;
    const metadata: Record<string, unknown> = {
      tool: EDIT_TOOLS.has(tool)
        ? tool === "apply_patch"
          ? "Edit"
          : tool
        : tool === "Bash"
          ? "Bash"
          : "other",
    };
    if (EDIT_TOOLS.has(tool))
      metadata.paths = editedPaths(memory.root, tool, input);
    if (tool === "Bash" && typeof input.command === "string") {
      const program =
        (input.command.trim().split(/\s+/)[0] ?? "").split("/").at(-1) ?? "";
      metadata.program = PROGRAMS.has(program) ? program : "other";
      const diff = (raw.tool_response as Record<string, unknown> | undefined)
        ?.bashEditDiff as Record<string, unknown> | undefined;
      if (Array.isArray(diff?.changedFiles))
        metadata.paths = (diff.changedFiles as unknown[])
          .filter((p): p is string => typeof p === "string")
          .map((p) => inside(memory.root, p))
          .filter(Boolean)
          .slice(0, 10);
    }
    if (agent === "claude")
      metadata.failed =
        event === "PostToolUseFailure" || typeof raw.tool_response === "string";
    const hostId =
      typeof raw.tool_use_id === "string" && raw.tool_use_id.length <= 256
        ? raw.tool_use_id
        : undefined;
    record(c, kind, metadata, hostId);
    return c.compact ? (compactBash(c) ?? "") : "";
  }
  if (event === "Stop" || event === "SessionEnd") {
    const { session, now } = record(
      c,
      kind,
      {},
      event === "Stop" && typeof raw.turn_id === "string"
        ? raw.turn_id
        : randomUUID(),
    );
    if (event === "SessionEnd")
      db.prepare(
        "UPDATE sessions SET ended_at=? WHERE project_id=? AND id=?",
      ).run(now, memory.pid, session);
    summarize(c, session, now);
  }
  return "";
}
