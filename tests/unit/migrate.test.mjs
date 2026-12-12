import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

test("a version 1 store upgrades in place with a backup and keeps its records", (t) => {
  const mask = process.umask(0o077);
  t.after(() => process.umask(mask));
  const home = mkdtempSync(join(tmpdir(), "leanrelay-migrate-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, "state"),
    root = join(home, "repo");
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(root);
  const db = new DatabaseSync(join(state, "state.sqlite"));
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec(
    readFileSync(new URL("../../migrations/001.sql", import.meta.url), "utf8"),
  );
  const pid = randomUUID(),
    sid = randomUUID(),
    now = new Date().toISOString();
  db.prepare("INSERT INTO projects VALUES(?,?,?,?,?)").run(
    pid,
    root,
    "repo",
    now,
    now,
  );
  db.prepare(
    "INSERT INTO sessions(id,project_id,host,native_id,started_at) VALUES(?,?,'manual',?,?)",
  ).run(sid, pid, sid, now);
  db.prepare(
    "INSERT INTO memories(id,project_id,session_id,kind,topic,content,content_hash,created_at,updated_at) VALUES(?,?,?,'decision','quyết định','Dùng Redis cho phiên đăng nhập','h',?,?)",
  ).run(randomUUID(), pid, sid, now, now);
  db.close();
  const run = (...args) =>
    spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: home, LEANRELAY_HOME: state },
      encoding: "utf8",
    });
  const status = run("status", "--project", root);
  assert.equal(status.status, 0, status.stderr);
  assert.ok(readdirSync(state).some((f) => /^state-v1-\d+\.sqlite$/.test(f)));
  const check = new DatabaseSync(join(state, "state.sqlite"));
  t.after(() => check.close());
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, 2);
  // remove_diacritics 2: an unaccented query matches Vietnamese text.
  assert.equal(
    check
      .prepare(
        "SELECT count(*) n FROM memory_fts WHERE memory_fts MATCH 'quyet'",
      )
      .get().n,
    1,
  );
});
