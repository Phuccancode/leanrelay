import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, execFile } from "node:child_process";
import { promisify } from "node:util";

test("concurrent WAL writers commit searchable UTF-8 rows across restart", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "leanrelay-runtime-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "probe.sqlite");
  let db = new DatabaseSync(path);
  assert.equal(db.prepare("PRAGMA journal_mode=WAL").get().journal_mode, "wal");
  db.exec("CREATE VIRTUAL TABLE docs USING fts5(text)");
  db.close();
  const writer = `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
    const insert = db.prepare('INSERT INTO docs VALUES (?)');
    for (let i=0;i<32;i++) insert.run('quyết định ' + process.argv[2] + ' ' + i);
    db.exec('COMMIT');
    db.close();`;
  await Promise.all(
    [0, 1, 2, 3].map((i) =>
      promisify(execFile)(process.execPath, ["-e", writer, path, String(i)], {
        env: { HOME: home },
      }),
    ),
  );
  db = new DatabaseSync(path);
  try {
    assert.equal(
      db
        .prepare("SELECT count(*) AS n FROM docs WHERE docs MATCH ?")
        .get('"quyết định"').n,
      128,
    );
  } finally {
    db.close();
  }
});

test("Linux child termination distinguishes exit status and signal", () => {
  const run = (code) => spawnSync(process.execPath, ["-e", code], { env: {} });
  assert.equal(run("process.exit(27)").status, 27);
  const child = run('process.kill(process.pid, "SIGTERM")');
  assert.equal(child.status, null);
  assert.equal(child.signal, "SIGTERM");
});
