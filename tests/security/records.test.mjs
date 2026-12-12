import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  statSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Memory } from "../../dist/memory.js";
import { capture } from "../../dist/hook.js";
import { prune, purge, exportProject } from "../../dist/maintenance.js";
import { config } from "../../dist/config.js";
import { find, readArtifact, compactAndStore } from "../../dist/artifact.js";
import { select } from "../../dist/filters/index.js";
import { setup } from "../../dist/setup.js";
import { migrate } from "../../dist/store.js";
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "leanrelay-private-")),
    root = join(home, "repo"),
    state = join(home, "state");
  mkdirSync(root);
  mkdirSync(state, { mode: 0o700 });
  const file = join(state, "state.sqlite"),
    db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;");
  migrate(db);
  const id = randomUUID();
  db.prepare("INSERT INTO projects VALUES(?,?,?,?,?)").run(
    id,
    root,
    "project",
    "2026",
    "2026",
  );
  const memory = new Memory(db, id, root);
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { db, memory, id, root, file, state, home };
}
test("redacts before SQLite, WAL, FTS and export; treats hook text as untrusted", (t) => {
  const { db, memory, id, root, file, state, home } = fixture(t);
  const canary = "zzSecretCanary991";
  const secretText =
    "password=" +
    canary +
    "\nBearer " +
    canary +
    "\n-----BEGIN PRIVATE KEY-----\n" +
    canary +
    "\n-----END PRIVATE KEY-----\nhttps://alice:" +
    canary +
    "@example.invalid";
  const put = memory.put({
    kind: "task",
    topic: "rotation",
    content: secretText,
  });
  assert.deepEqual(
    memory.put({ kind: "task", topic: "rotation", content: secretText }),
    { ...put, duplicate: true },
  );
  memory.checkpoint({
    goal: secretText,
    pending: [],
    completed: [],
    decisions: [],
    refs: [],
    verification: [],
  });
  const event = {
    cwd: root,
    session_id: canary,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_response: secretText,
    tool_input: { command: secretText },
  };
  for (let i = 0; i < 2; i++)
    capture(db, memory, "claude", "PostToolUse", event);
  capture(db, memory, "claude", "Stop", {
    ...event,
    hook_event_name: "Stop",
  });
  assert.equal(db.prepare("SELECT count(*) n FROM events").get().n, 2);
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM checkpoints WHERE kind='mechanical'")
      .get().n,
    1,
  );
  const out = join(home, "out.json");
  exportProject(memory, out, "json", false, state);
  for (const path of [file, file + "-wal", file + "-shm", out])
    if (existsSync(path))
      assert.equal(readFileSync(path).includes(canary), false);
  assert.equal(statSync(out).mode & 511, 384);
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM memory_fts WHERE memory_fts MATCH ?")
      .get(canary).n,
    0,
  );
  for (const budget of [100, 101, 120, 800, 1200])
    assert.ok(
      Buffer.byteLength(
        memory.recall({ query: 'rotation OR " NEAR', budget }).text,
      ) <= budget,
    );
});
test("superseding, expiry, index cleanup, and scoped purge", (t) => {
  const { db, memory, id } = fixture(t);
  const old = memory.put({
    kind: "decision",
    topic: "old",
    content: "oldcontent",
  });
  memory.put({ kind: "decision", topic: "new", content: "newcontent" }, old.id);
  assert.equal(memory.recall({ query: "oldcontent" }).items.length, 0);
  const artifact = randomUUID();
  db.prepare(
    "INSERT INTO artifacts(id,project_id,session_id,stdout,stderr,sha256,output_bytes,truncated,exit_code,signal,created_at,expires_at) VALUES(?,?,NULL,?,?,?,?,0,0,NULL,?,?)",
  ).run(artifact, id, "expired", "", "checksum", 7, "2000", "2001");
  db.prepare(
    "INSERT INTO artifact_fts(artifact_id,stream,body) VALUES(?,'stdout',?)",
  ).run(artifact, "expired");
  assert.deepEqual(find(memory, { query: "expired", limit: 5 }).items, []);
  assert.throws(() =>
    readArtifact(memory, {
      id: artifact,
      stream: "stdout",
      offset: 0,
      limit: 10,
    }),
  );
  assert.equal(prune(memory, false).counts.artifacts, 1);
  prune(memory, true);
  assert.equal(db.prepare("SELECT count(*) n FROM artifact_fts").get().n, 0);
  purge(memory);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM memory_fts WHERE memory_fts MATCH 'newcontent'",
      )
      .get().n,
    0,
  );
});
test("rejects changed managed config, symlink destination, and unknown settings", (t) => {
  const { memory, root, state } = fixture(t),
    path = join(root, ".mcp.json");
  setup(memory, state, "claude", false, true);
  writeFileSync(path, '{"mcpServers":{"leanrelay":{"command":"user-edit"}}}');
  assert.throws(() => setup(memory, state, "claude", true, true));
  assert.match(readFileSync(path, "utf8"), /user-edit/);
  symlinkSync(state, join(root, ".codex"));
  assert.throws(() => setup(memory, state, "codex", false, true));
  writeFileSync(join(state, "config.json"), '{"network":true}');
  assert.throws(() => config(state));
});
test("foreign keys block cross-project sessions and storage failure rolls back", (t) => {
  const { memory, db, id } = fixture(t);
  const session = memory.session(),
    other = randomUUID();
  db.prepare("INSERT INTO projects VALUES(?,?,?,?,?)").run(
    other,
    "/other",
    "other",
    "now",
    "now",
  );
  assert.throws(
    () =>
      db
        .prepare("INSERT INTO events VALUES(?,?,?,'e','start','now','{}')")
        .run(randomUUID(), other, session),
    /FOREIGN KEY/,
  );
  const saved = memory.put({
    kind: "decision",
    topic: "stable",
    content: "stable",
  });
  db.exec(
    "CREATE TRIGGER fail_insert BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT,'storage unavailable'); END",
  );
  assert.throws(() =>
    memory.put({ kind: "task", topic: "new", content: "new" }, saved.id),
  );
  assert.equal(
    db
      .prepare("SELECT status FROM memories WHERE project_id=? AND id=?")
      .get(id, saved.id).status,
    "active",
  );
});

test("SQLite page exhaustion rolls back the fact and FTS entry", (t) => {
  const { db, memory } = fixture(t);
  const limit = db.prepare("PRAGMA page_count").get().page_count;
  db.exec("PRAGMA max_page_count=" + limit);
  let written = 0,
    failed = false;
  for (let i = 0; i < 200; i++) {
    try {
      memory.put({
        kind: "lesson",
        topic: "full",
        content: "x".repeat(1600) + i,
      });
      written++;
    } catch {
      failed = true;
      break;
    }
  }
  assert.equal(failed, true);
  assert.equal(db.prepare("SELECT count(*) n FROM memories").get().n, written);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM memory_fts WHERE memory_fts MATCH 'full'",
      )
      .get().n,
    written,
  );
});

test("opt-in managed instructions coexist with user text and uninstall independently", (t) => {
  const { memory, root, state } = fixture(t);
  const path = join(root, "AGENTS.md");
  writeFileSync(path, "Keep my instructions.\n");
  setup(memory, state, "codex", false, true, true);
  assert.match(readFileSync(path, "utf8"), /call the leanrelay recall tool/);
  assert.deepEqual(setup(memory, state, "codex", false, true, true).files, []);
  writeFileSync(path, readFileSync(path, "utf8") + "Later user addition.\n");
  setup(memory, state, "codex", true, true);
  assert.equal(
    readFileSync(path, "utf8"),
    "Keep my instructions.\nLater user addition.\n",
  );
});

test("expired and foreign artifacts cannot be recovered by ID or FTS query", (t) => {
  const { db, memory, id } = fixture(t),
    artifact = randomUUID();
  const other = randomUUID();
  db.prepare("INSERT INTO projects VALUES(?,?,?,?,?)").run(
    other,
    "/other",
    "other",
    "now",
    "now",
  );
  db.prepare(
    "INSERT INTO artifacts(id,project_id,session_id,stdout,stderr,sha256,output_bytes,truncated,exit_code,signal,created_at,expires_at) VALUES(?,?,NULL,?,?,?,?,0,0,NULL,?,?)",
  ).run(artifact, other, "quyết định", "", "hash", 16, "2026", "2099");
  db.prepare(
    "INSERT INTO artifact_fts(artifact_id,stream,body) VALUES(?,'stdout',?)",
  ).run(artifact, "quyết định");
  assert.equal(find(memory, { query: "quyết", limit: 10 }).items.length, 0);
  assert.throws(() =>
    readArtifact(memory, {
      id: artifact,
      stream: "stdout",
      offset: 0,
      limit: 100,
    }),
  );
  db.prepare("UPDATE artifacts SET project_id=? WHERE id=?").run(id, artifact);
  const base = { id: artifact, stream: "stdout", offset: 0, limit: 5 };
  const first = readArtifact(memory, base);
  const rest = readArtifact(memory, {
    ...base,
    offset: first.nextOffset,
    limit: 30,
  });
  assert.equal(first.text + rest.text, "quyết định");
  assert.throws(() => readArtifact(memory, { ...base, offset: 999 }));
});

test("busy database rejects conflicting fact within configured timeout", (t) => {
  const { memory, db, file } = fixture(t);
  const writer = new DatabaseSync(file);
  try {
    writer.exec("BEGIN IMMEDIATE");
    db.exec("PRAGMA busy_timeout=20");
    assert.throws(
      () =>
        memory.put({
          kind: "task",
          topic: "retry",
          content: "retry only once",
        }),
      /locked/,
    );
    writer.exec("ROLLBACK");
    assert.equal(
      memory.put({ kind: "task", topic: "retry", content: "retry only once" })
        .duplicate,
      false,
    );
    assert.equal(db.prepare("SELECT count(*) n FROM memories").get().n, 1);
  } finally {
    writer.close();
  }
});

test("uninstall rejects user extensions inside a managed TOML table", (t) => {
  const { memory, state, root } = fixture(t);
  setup(memory, state, "codex", false, true);
  const path = join(root, ".codex/config.toml"),
    edited = readFileSync(path, "utf8") + "startup_timeout_sec = 42\n";
  writeFileSync(path, edited);
  assert.throws(() => setup(memory, state, "codex", true, true));
  assert.equal(readFileSync(path, "utf8"), edited);
});

test("artifact search labels never carry argument values", (t) => {
  const { db, memory } = fixture(t);
  const argv = [
    "curl",
    "-s",
    "-u",
    "admin:Sup3rS3cretPw",
    "file:///items.json",
  ];
  const stdout = JSON.stringify(
    Array.from({ length: 60 }, (_, i) => ({
      id: i,
      name: "item " + i,
      status: "ok",
    })),
    null,
    2,
  );
  const shown = compactAndStore(memory, select(argv), argv, stdout, "", 0, {
    ttlDays: 1,
  });
  assert.ok(shown);
  const row = db.prepare("SELECT command FROM artifacts").get();
  assert.equal(row.command, "curl");
  assert.doesNotMatch(
    JSON.stringify(find(memory, { query: "item", limit: 5 })),
    /Sup3r/,
  );
});
