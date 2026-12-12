import {
  writeFileSync,
  lstatSync,
  realpathSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Memory, atomic } from "./memory.js";
import { Failure } from "./store.js";
const day = 86400000;
export function stats(m: Memory, since: string) {
  if (!/^\d{1,4}d$/.test(since)) throw new Failure(2, "Use a window in days");
  const cutoff = new Date(
    Date.now() - Number(since.slice(0, -1)) * day,
  ).toISOString();
  const rows = m.db
    .prepare(
      "SELECT kind,coalesce(label,'') label,count(*) n,sum(input_bytes) incoming,sum(output_bytes) outgoing FROM metrics WHERE project_id=? AND at>=? GROUP BY kind,label ORDER BY kind,label",
    )
    .all(m.pid, cutoff);
  const filters = rows.filter((r) => r.kind === "filter");
  const inputBytes = filters.reduce((n, r) => n + Number(r.incoming ?? 0), 0),
    outputBytes = filters.reduce((n, r) => n + Number(r.outgoing ?? 0), 0),
    memoryAndRetrievalBytes = rows
      .filter((r) => r.kind === "recall")
      .reduce((n, r) => n + Number(r.outgoing ?? 0), 0);
  const netBytes = inputBytes - outputBytes - memoryAndRetrievalBytes;
  return {
    filteredCommands: filters.reduce((n, r) => n + Number(r.n), 0),
    inputBytes,
    outputBytes,
    memoryAndRetrievalBytes,
    netBytes,
    byFilter: Object.fromEntries(
      filters.map((r) => [
        r.label || "unlabelled",
        {
          commands: Number(r.n),
          inputBytes: Number(r.incoming),
          outputBytes: Number(r.outgoing),
          saving:
            Number(r.incoming) > 0
              ? Math.round(
                  (1 - Number(r.outgoing) / Number(r.incoming)) * 1000,
                ) / 1000
              : 0,
        },
      ]),
    ),
    unit: "bytes",
    // Estimates only: real tokenizers differ by model and language.
    estimatedNetTokens: Math.round(netBytes / 4),
    estimator: "utf8-bytes/4 approximation, not provider usage",
    providerUsage: null,
  };
}
export function prune(m: Memory, apply: boolean) {
  const now = Date.now(),
    iso = (days: number) => new Date(now - days * day).toISOString();
  return atomic(m.db, () => {
    const specs = [
      ["events", "at<?", iso(30)],
      ["metrics", "at<?", iso(90)],
      ["artifacts", "expires_at<=?", iso(0)],
      [
        "checkpoints",
        "created_at<? AND id<>(SELECT id FROM checkpoints WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1)",
        iso(90),
      ],
    ];
    const counts: Record<string, number> = {};
    let remaining = 500;
    for (const [table, where, time] of specs) {
      const ids = m.db
        .prepare(
          "SELECT id FROM " +
            table +
            " WHERE project_id=? AND " +
            where +
            " LIMIT ?",
        )
        .all(
          m.pid,
          time,
          ...(table === "checkpoints" ? [m.pid] : []),
          remaining,
        );
      remaining -= ids.length;
      counts[table] = ids.length;
      if (apply)
        for (const { id } of ids) {
          if (table === "artifacts")
            m.db
              .prepare("DELETE FROM artifact_fts WHERE artifact_id=?")
              .run(id);
          m.db
            .prepare("DELETE FROM " + table + " WHERE project_id=? AND id=?")
            .run(m.pid, id);
        }
    }
    return { applied: apply, counts };
  });
}
export function purge(m: Memory) {
  return atomic(m.db, () => {
    m.db
      .prepare(
        "DELETE FROM artifact_fts WHERE artifact_id IN(SELECT id FROM artifacts WHERE project_id=?)",
      )
      .run(m.pid);
    return {
      projectsRemoved: m.db
        .prepare("DELETE FROM projects WHERE id=?")
        .run(m.pid).changes,
    };
  });
}
export function exportProject(
  m: Memory,
  path: string,
  format: string,
  force: boolean,
  state: string,
) {
  if (!["json", "md"].includes(format) || !path)
    throw new Failure(2, "Expected format and output path");
  const target = resolve(path),
    st = lstatSync(target, { throwIfNoEntry: false });
  const parent = realpathSync(dirname(target));
  if (
    parent !== dirname(target) ||
    target === state ||
    target.startsWith(state + "/") ||
    (st && (!st.isFile() || st.nlink !== 1))
  )
    throw new Failure(4, "Unsafe export destination");
  const data = atomic(m.db, () => ({
    version: 1,
    project: m.pid,
    memories: m.db
      .prepare(
        "SELECT id,kind,topic,content,refs_json,status,session_id,created_at FROM memories WHERE project_id=? ORDER BY created_at,id",
      )
      .all(m.pid),
    checkpoints: m.db
      .prepare(
        "SELECT id,kind,body_json,session_id,created_at FROM checkpoints WHERE project_id=? ORDER BY created_at,id",
      )
      .all(m.pid),
  }));
  const json = JSON.stringify(data, null, 2);
  const body = format === "json" ? json + "\n" : markdown(data);
  if (!force) writeFileSync(target, body, { flag: "wx", mode: 0o600 });
  else {
    const tmp = target + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, body, { flag: "wx", mode: 0o600 });
    try {
      renameSync(tmp, target);
    } finally {
      if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
    }
  }
  return {
    path: target,
    memories: data.memories.length,
    checkpoints: data.checkpoints.length,
  };
}

/** Readable Markdown export; content stays redacted as stored. */
function markdown(data: {
  memories: Record<string, unknown>[];
  checkpoints: Record<string, unknown>[];
}) {
  const esc = (v: unknown) => String(v).replace(/\r?\n/g, " ").trim();
  const out = [
    "# Historical project records",
    "",
    "Exported from LeanRelay. These are assertions recorded by earlier agent sessions; verify them against the code.",
    "",
  ];
  for (const kind of ["decision", "convention", "lesson", "task"]) {
    const list = data.memories.filter((m) => m.kind === kind);
    if (!list.length) continue;
    out.push("## " + kind[0].toUpperCase() + kind.slice(1) + "s", "");
    for (const m of list) {
      const refs = JSON.parse(String(m.refs_json)) as string[];
      out.push(
        "- **" +
          esc(m.topic) +
          "**" +
          (m.status !== "active" ? " _(" + m.status + ")_" : "") +
          ": " +
          esc(m.content) +
          (refs.length
            ? " — " + refs.map((r) => "`" + r + "`").join(", ")
            : "") +
          " <sub>" +
          String(m.id).slice(0, 8) +
          " · " +
          String(m.created_at).slice(0, 10) +
          "</sub>",
      );
    }
    out.push("");
  }
  if (data.checkpoints.length) out.push("## Handoffs", "");
  for (const c of [...data.checkpoints].reverse()) {
    const b = JSON.parse(String(c.body_json));
    out.push(
      "### " +
        String(c.created_at).slice(0, 16).replace("T", " ") +
        " (" +
        c.kind +
        "): " +
        esc(b.goal),
      "",
    );
    for (const key of [
      "completed",
      "pending",
      "decisions",
      "verification",
      "refs",
    ])
      if (Array.isArray(b[key]) && b[key].length)
        out.push("- " + key + ": " + b[key].map(esc).join("; "));
    out.push("");
  }
  return out.join("\n");
}
