import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { constants } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { Memory, atomic } from "./memory.js";
import { redact, terms, clip } from "./privacy.js";
import { Failure } from "./store.js";
import { select } from "./filters/index.js";

// Programs whose first non-option argument is a subcommand name.
const SUBCOMMANDS = new Set([
  "git",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "cargo",
  "go",
  "docker",
  "kubectl",
  "gh",
  "uv",
  "pip",
  "pip3",
  "make",
  "dotnet",
  "deno",
]);

/** Outputs smaller than this are cheaper to show than to summarize. */
const MIN_BYTES = 768;
/** A compact result must save at least this fraction to replace the raw output. */
const MIN_SAVING = 0.2;

const shortId = z.string().regex(/^[0-9a-f]{8}(?:[0-9a-f-]{0,28})$/i);
export const search = z.strictObject({
  query: z.string().min(1).max(512),
  limit: z.int().min(1).max(10).default(5),
});
export const slice = z.strictObject({
  id: shortId,
  stream: z.enum(["stdout", "stderr"]).default("stdout"),
  offset: z.int().nonnegative().default(0),
  limit: z.int().min(1).max(4096).default(2048),
});

/** Resolve a full UUID or a unique prefix of at least 8 characters within the project. */
export function resolveId(
  m: Memory,
  table: "artifacts" | "memories",
  id: string,
) {
  const extra = table === "artifacts" ? " AND expires_at>?" : "";
  const params: string[] = [m.pid, id.toLowerCase() + "%"];
  if (extra) params.push(new Date().toISOString());
  const rows = m.db
    .prepare(
      "SELECT id FROM " +
        table +
        " WHERE project_id=? AND id LIKE ?" +
        extra +
        " LIMIT 2",
    )
    .all(...params);
  if (rows.length !== 1)
    throw new Failure(
      3,
      rows.length
        ? "Ambiguous id prefix"
        : (table === "artifacts" ? "Artifact" : "Memory") + " unavailable",
    );
  return String(rows[0].id);
}

export function find(m: Memory, args: z.output<typeof search>) {
  const match = terms(args.query);
  if (!match) return { items: [], truncated: false };
  const rows = m.db
    .prepare(
      "SELECT a.id,f.stream,a.command,a.created_at,snippet(artifact_fts,2,'','','…',10) excerpt FROM artifact_fts f JOIN artifacts a ON a.id=f.artifact_id WHERE artifact_fts MATCH ? AND a.project_id=? AND a.expires_at>? ORDER BY rank,a.id LIMIT ?",
    )
    .all(match, m.pid, new Date().toISOString(), args.limit + 1);
  return {
    items: rows.slice(0, args.limit).map((r) => ({
      id: String(r.id).slice(0, 8),
      stream: r.stream,
      command: r.command || undefined,
      at: String(r.created_at).slice(0, 16),
      excerpt: clip(String(r.excerpt), 160),
    })),
    truncated: rows.length > args.limit,
  };
}

export function readArtifact(m: Memory, args: z.output<typeof slice>) {
  const id = resolveId(m, "artifacts", args.id);
  const row = m.db
    .prepare(
      "SELECT stdout,stderr,truncated FROM artifacts WHERE project_id=? AND id=? AND expires_at>?",
    )
    .get(m.pid, id, new Date().toISOString());
  if (!row) throw new Failure(3, "Artifact unavailable");
  const bytes = Buffer.from(String(row[args.stream]));
  if (args.offset > bytes.length) throw new Failure(2, "Offset outside stream");
  let start = args.offset;
  while (start < bytes.length && (bytes[start] & 192) === 128) start++;
  let end = Math.min(bytes.length, start + args.limit);
  while (end > start && end < bytes.length && (bytes[end] & 192) === 128) end--;
  if (end === start && start < bytes.length)
    throw new Failure(2, "Increase limit for UTF-8 character");
  return {
    text: bytes.subarray(start, end).toString(),
    nextOffset: end < bytes.length ? end : undefined,
    totalBytes: bytes.length,
    truncated: !!row.truncated,
    redacted: true,
  };
}

const sensitive =
  /(?:^|[\/\s])(?:\.env(?:\.|$)|\.ssh(?:\/|$)|\.aws(?:\/|$)|credentials(?:\.|$)|id_rsa|[^/\s]*\.(?:pem|key)\b)|(?:api[_-]?key|password|authorization|access[_-]?token)\s*[:=]/i;

const sensitiveContent = new RegExp(sensitive.source, "im");

function within(root: string) {
  try {
    const cwd = realpathSync(process.cwd());
    return cwd === root || cwd.startsWith(root.replace(/\/$/, "") + "/");
  } catch {
    return false;
  }
}

/**
 * Filter captured output, store the full text as an artifact when lines were
 * dropped, record metrics, and return the text to show. Returns null when the
 * raw output must be shown instead (secret-like, small, not compressible,
 * declined by the filter, or storage failed).
 */
export function compactAndStore(
  m: Memory,
  chosen: NonNullable<ReturnType<typeof select>>,
  argv: string[],
  stdout: string,
  stderr: string,
  status: number,
  cfg: { ttlDays: number },
  start = performance.now(),
) {
  const bytes = Buffer.byteLength(stdout) + Buffer.byteLength(stderr);
  if (bytes < MIN_BYTES) return null;
  // Secret-like content is never stored and never rewritten.
  if (
    sensitiveContent.test(stdout) ||
    sensitiveContent.test(stderr) ||
    redact(stdout) !== stdout.normalize("NFC") ||
    redact(stderr) !== stderr.normalize("NFC")
  )
    return null;
  let compact;
  try {
    compact = chosen.filter.apply(
      { argv, stdout, stderr, exit: status },
      chosen.cmd,
    );
  } catch {
    compact = null;
  }
  if (!compact) return null;
  const id = randomUUID(),
    now = new Date();
  const total = (stdout + stderr).split("\n").length - 1;
  const errText = compact.stderr ?? "";
  const shownLines = (compact.text + errText).split("\n").length - 1;
  const footer = compact.lossy
    ? "[leanrelay " +
      chosen.filter.name +
      ": " +
      (shownLines < total
        ? shownLines + " of " + total + " lines shown"
        : "compacted from " + bytes + " bytes") +
      "; full output: leanrelay artifact show " +
      id.slice(0, 8) +
      "]\n"
    : "";
  const shown = compact.text + footer;
  if (
    Buffer.byteLength(shown) + Buffer.byteLength(errText) >
    bytes * (1 - MIN_SAVING)
  )
    return null;
  // A label for search results: never argument values, which can hold credentials.
  const sub = chosen.cmd.sub ?? "";
  const command =
    SUBCOMMANDS.has(chosen.cmd.program) && /^[a-z][a-z0-9-]{0,24}$/.test(sub)
      ? chosen.cmd.program + " " + sub
      : chosen.cmd.program.slice(0, 32);
  try {
    atomic(m.db, () => {
      if (compact.lossy) {
        m.db
          .prepare(
            "INSERT INTO artifacts(id,project_id,session_id,stdout,stderr,sha256,output_bytes,truncated,exit_code,signal,created_at,expires_at,command,filter) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            id,
            m.pid,
            m.session(),
            stdout,
            stderr,
            createHash("sha256")
              .update(stdout)
              .update("\0")
              .update(stderr)
              .digest("hex"),
            bytes,
            0,
            status,
            null,
            now.toISOString(),
            new Date(+now + cfg.ttlDays * 86400000).toISOString(),
            command,
            chosen.filter.name,
          );
        const index = m.db.prepare(
          "INSERT INTO artifact_fts(artifact_id,stream,body) VALUES(?,?,?)",
        );
        if (stdout) index.run(id, "stdout", stdout);
        if (stderr) index.run(id, "stderr", stderr);
      }
      m.db
        .prepare(
          "INSERT INTO metrics(id,project_id,session_id,kind,input_bytes,output_bytes,estimated_input_tokens,estimated_output_tokens,estimator,duration_ms,at,label) VALUES(?,?,NULL,'filter',?,?,?,?,'utf8-bytes/4 approximation',?,?,?)",
        )
        .run(
          randomUUID(),
          m.pid,
          bytes,
          Buffer.byteLength(shown),
          Math.ceil(bytes / 4),
          Math.ceil(Buffer.byteLength(shown) / 4),
          Math.round(performance.now() - start),
          now.toISOString(),
          chosen.filter.name,
        );
    });
  } catch {
    // Storage failure: the agent still receives the complete output.
    return null;
  }
  return { stdout: shown, stderr: errText };
}

export async function execute(
  m: Memory | null,
  argv: string[],
  raw: boolean,
  cfg: { enabled: boolean; maxBytes: number; ttlDays: number },
) {
  if (!argv.length) throw new Failure(2, "Expected a child program");
  if (
    argv.some((a) => sensitive.test(a)) ||
    ["env", "printenv", "ssh-add", "aws", "pass", "security"].includes(
      argv[0].split("/").at(-1)!,
    ) ||
    (argv[0] === "git" && argv[1]?.startsWith("credential"))
  )
    throw new Failure(4, "Use host-native credential handling");
  const chosen =
    m && cfg.enabled && !raw && within(m.root) ? select(argv) : null;
  const start = performance.now();
  const child = spawn(argv[0], argv.slice(1), {
    shell: false,
    stdio: chosen
      ? ["inherit", "pipe", chosen.filter.stderr ? "pipe" : "inherit"]
      : "inherit",
  });
  const out: Buffer[] = [],
    err: Buffer[] = [];
  let bytes = 0,
    overflow = false;
  const write = (
    stream: NodeJS.WriteStream,
    source: NodeJS.ReadableStream | null,
    buf: Buffer,
  ) => {
    if (!stream.write(buf)) {
      source?.pause();
      stream.once("drain", () => source?.resume());
    }
  };
  const collect =
    (
      chunks: Buffer[],
      stream: NodeJS.WriteStream,
      source: NodeJS.ReadableStream | null,
    ) =>
    (buf: Buffer) => {
      bytes += buf.length;
      if (bytes > cfg.maxBytes && !overflow) {
        // Too large to store: stop capturing and stream everything as is.
        overflow = true;
        if (out.length) write(process.stdout, child.stdout, Buffer.concat(out));
        if (err.length) write(process.stderr, child.stderr, Buffer.concat(err));
        out.length = err.length = 0;
      }
      if (overflow) write(stream, source, buf);
      else chunks.push(buf);
    };
  child.stdout?.on("data", collect(out, process.stdout, child.stdout));
  child.stderr?.on("data", collect(err, process.stderr, child.stderr));
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
  const int = forward("SIGINT"),
    term = forward("SIGTERM");
  process.on("SIGINT", int);
  process.on("SIGTERM", term);
  try {
    const status = await new Promise<number>((resolve, reject) => {
      child.once("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") {
          console.error("Child program unavailable");
          resolve(127);
        } else reject(e);
      });
      child.once("close", (code, sig) =>
        resolve(code ?? 128 + (sig ? constants.signals[sig] : 0)),
      );
    });
    if (!m || !chosen || overflow) return status;
    const stdoutBuf = Buffer.concat(out),
      stderrBuf = Buffer.concat(err);
    const passthrough = () => {
      if (stdoutBuf.length) process.stdout.write(stdoutBuf);
      if (stderrBuf.length) process.stderr.write(stderrBuf);
      return status;
    };
    let stdout: string, stderr: string;
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      stdout = decoder.decode(stdoutBuf);
      stderr = decoder.decode(stderrBuf);
    } catch {
      return passthrough();
    }
    const shown = compactAndStore(
      m,
      chosen,
      argv,
      stdout,
      stderr,
      status,
      cfg,
      start,
    );
    if (!shown) return passthrough();
    process.stdout.write(shown.stdout);
    if (shown.stderr) process.stderr.write(shown.stderr);
    return status;
  } finally {
    process.off("SIGINT", int);
    process.off("SIGTERM", term);
  }
}
