import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { Memory } from "../../dist/memory.js";
import { migrate } from "../../dist/store.js";
import { queryTerms, searchTerms, fold } from "../../dist/recall.js";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "leanrelay-recall-")),
    root = join(home, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...a) =>
    execFileSync("git", ["-C", root, ...a], { env, encoding: "utf8" });
  git("init", "-q");
  for (const f of ["auth.ts", "db.ts", "keep.ts"])
    writeFileSync(join(root, "src", f), f);
  git("add", ".");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-qm",
    "base",
  );
  const db = new DatabaseSync(join(home, "state.sqlite"));
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON; BEGIN");
  migrate(db);
  db.exec("COMMIT");
  const pid = randomUUID(),
    other = randomUUID();
  const insert = db.prepare("INSERT INTO projects VALUES(?,?,?,?,?)");
  insert.run(pid, root, "repo", "x", "x");
  insert.run(other, join(home, "other"), "other", "x", "x");
  const m = new Memory(db, pid, root);
  for (let i = 0; i < 30; i++)
    m.put({
      kind: "lesson",
      topic: "misc" + i,
      content: "Unrelated logging note " + i + " about retry format",
      importance: 2,
    });
  return { m, db, root, git, other, home };
}

test("query terms keep identifiers as phrases and drop function words", () => {
  const terms = queryTerms(
    "How do we call getUserById in src/db.ts and the cache?",
  );
  const exprs = terms.map((t) => t.expr);
  assert.ok(exprs.includes('("getuserbyid" OR "get user by id")'));
  assert.ok(exprs.includes('"src db ts"'));
  assert.ok(exprs.includes('"cache"'));
  assert.ok(!exprs.some((e) => /"(?:how|do|we|the|and|in)"/.test(e)));
  assert.ok(
    queryTerms('x" OR NEAR(a b) * ^').every(
      (t) => /^[("]/.test(t.expr) && !/[*^]/.test(t.expr.replace(/"\*$/, "")),
    ),
  );
  assert.equal(fold("Quyết Định đúng"), "quyet dinh dung");
  assert.match(searchTerms("Dùng refreshAccessToken"), /refresh access token/);
  assert.match(searchTerms("Dùng refreshAccessToken"), /dung/);
});

test("relevant facts pass the coverage gate and unrelated queries return nothing", (t) => {
  const { m } = fixture(t);
  const auth = m.put({
    kind: "decision",
    topic: "auth",
    content: "Refresh token rotation uses Redis; see refreshAccessToken",
    refs: ["src/auth.ts"],
    importance: 4,
  });
  const viet = m.put({
    kind: "decision",
    topic: "xác thực",
    content: "Quyết định: phiên đăng nhập lưu trong Redis",
  });
  const ident = m.put({
    kind: "convention",
    topic: "db",
    content: "Use getUserById instead of raw SQL in handlers",
    refs: ["src/db.ts"],
  });
  const ids = (q) => m.recall({ query: q }).items.map((i) => i.id);
  assert.deepEqual(ids("refresh token redis"), [auth.id]);
  assert.deepEqual(ids("refreshAccessToken"), [auth.id]);
  assert.deepEqual(ids("get user by id"), [ident.id]);
  assert.deepEqual(ids("quyet dinh phien dang nhap"), [viet.id]);
  assert.deepEqual(ids("weather forecast tomorrow"), []);
  // A common word alone is not evidence of relevance.
  assert.deepEqual(ids("note"), []);
});

test("staleness is judged per reference, not by HEAD movement alone", (t) => {
  const { m, root, git } = fixture(t);
  const a = m.put({
    kind: "decision",
    topic: "auth",
    content: "Auth refresh lives in authModule",
    refs: ["src/auth.ts"],
  });
  const b = m.put({
    kind: "decision",
    topic: "keep",
    content: "Keep helper keepModule small",
    refs: ["src/keep.ts"],
  });
  writeFileSync(join(root, "README.md"), "new commit");
  git("add", ".");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-qm",
    "unrelated",
  );
  assert.equal(m.recall({ query: "keepModule" }).items[0].stale, null);
  writeFileSync(join(root, "src", "auth.ts"), "edited");
  assert.match(
    m.recall({ query: "authModule" }).items[0].stale,
    /changed src\/auth.ts/,
  );
  rmSync(join(root, "src", "keep.ts"));
  assert.match(
    m.recall({ query: "keepModule" }).items[0].stale,
    /missing src\/keep.ts/,
  );
  assert.match(m.get(a.id.slice(0, 8)).stale, /changed/);
  assert.equal(m.get(b.id).id, b.id);
});

test("duplicates reinforce, near-duplicates are reported and supersedes replaces", (t) => {
  const { m } = fixture(t);
  const first = m.put({
    kind: "decision",
    topic: "cache",
    content: "Cache TTL for pricing is 300 seconds",
    refs: ["src/db.ts"],
    importance: 2,
  });
  const again = m.put({
    kind: "decision",
    topic: "cache",
    content: "Cache  TTL for pricing is 300 seconds",
    refs: ["src/auth.ts"],
    importance: 4,
  });
  assert.deepEqual(again, { id: first.id, duplicate: true });
  const full = m.get(first.id);
  assert.equal(full.importance, 4);
  assert.deepEqual(full.refs, ["src/db.ts", "src/auth.ts"]);
  const near = m.put({
    kind: "decision",
    topic: "cache",
    content: "Cache TTL for pricing is 600 seconds",
  });
  assert.deepEqual(near.similar, [first.id]);
  const replaced = m.put({
    kind: "decision",
    topic: "cache",
    content: "Pricing cache TTL is 900 seconds",
    supersedes: first.id.slice(0, 8),
  });
  assert.equal(m.get(first.id).status, "superseded");
  const found = m.recall({ query: "pricing cache ttl" }).items.map((i) => i.id);
  assert.ok(found.includes(replaced.id) && !found.includes(first.id));
});

test("rendered recall never exceeds its budget and never leaks other projects", (t) => {
  const { m, db, root, other } = fixture(t);
  for (let i = 0; i < 40; i++)
    m.put({
      kind: "task",
      topic: "deploy" + (i % 4),
      content:
        "Deploy pipeline step " + i + " ".repeat(i % 3) + "x".repeat(i * 37),
    });
  m.checkpoint({
    goal: "Ship deploy pipeline " + "g".repeat(400),
    completed: Array(10).fill("done ".repeat(40)),
    pending: Array(10).fill("pending ".repeat(30)),
    decisions: [],
    verification: [],
    refs: ["src/auth.ts"],
  });
  const foreign = new Memory(db, other, root);
  foreign.put({
    kind: "task",
    topic: "deploy",
    content: "Foreign deploy secret plan",
  });
  for (const budget of [100, 150, 300, 800, 1200])
    for (const query of ["", "deploy pipeline", "deploy1", "x"]) {
      const r = m.recall({ query, budget });
      assert.ok(Buffer.byteLength(r.text) <= budget, budget + " " + query);
      assert.doesNotMatch(r.text, /Foreign/);
    }
  const resume = m.recall({ budget: 600 }).text;
  assert.match(resume, /handoff \(/);
  assert.match(resume, /pending: /);
});

test("no-query recall shows the handoff and only important conventions", (t) => {
  const { m } = fixture(t);
  const rule = m.put({
    kind: "convention",
    topic: "errors",
    content: "Wrap handler errors with AppError",
    importance: 5,
  });
  m.put({
    kind: "convention",
    topic: "minor",
    content: "Prefer short names",
    importance: 3,
  });
  const r = m.recall({});
  assert.deepEqual(
    r.items.map((i) => i.id),
    [rule.id],
  );
  assert.match(r.text, /key facts/);
});
