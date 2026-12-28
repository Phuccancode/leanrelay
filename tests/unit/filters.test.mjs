import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fixtures } from "../../bench/fixtures.mjs";
import { select, parseCommand } from "../../dist/filters/index.js";
import { compactDiff } from "../../dist/filters/git.js";
import { collapseFrames } from "../../dist/filters/text.js";

function apply(f) {
  const s = select(f.argv);
  if (!s) return null;
  return s.filter.apply(
    {
      argv: f.argv,
      stdout: f.stdout,
      stderr: s.filter.stderr ? f.stderr : "",
      exit: f.exit,
    },
    s.cmd,
  );
}

test("every fixture keeps its gold evidence and supported verbose output shrinks", () => {
  const savings = [];
  for (const f of fixtures) {
    const result = apply(f);
    if (f.passthrough) {
      assert.equal(result, null, f.name);
      continue;
    }
    assert.ok(result, f.name + " was declined");
    const shown = result.text + (result.stderr ?? "");
    for (const gold of f.gold)
      assert.ok(shown.includes(gold), f.name + " lost: " + gold);
    const raw = Buffer.byteLength(f.stdout + f.stderr);
    savings.push(1 - Buffer.byteLength(shown) / raw);
  }
  savings.sort((a, b) => a - b);
  const median = savings[Math.floor(savings.length / 2)];
  assert.ok(median >= 0.5, "median saving " + median);
});

test("failing runs whose lines all look like passing noise pass through", () => {
  const out = Array.from({ length: 50 }, (_, i) => "PASS suite" + i).join("\n");
  const s = select(["pytest", "-q"]);
  assert.equal(
    s.filter.apply({ argv: [], stdout: out, stderr: "", exit: 1 }, s.cmd),
    null,
  );
});

test("wrapper programs and global options are unwrapped", () => {
  assert.equal(parseCommand(["npx", "--yes", "jest"]).program, "jest");
  assert.equal(
    parseCommand(["python3", "-m", "pytest", "-q"]).program,
    "pytest",
  );
  assert.equal(parseCommand(["uv", "run", "pytest"]).program, "pytest");
  const git = parseCommand([
    "/usr/bin/git",
    "-C",
    "repo",
    "--no-pager",
    "diff",
  ]);
  assert.deepEqual([git.program, git.sub], ["git", "diff"]);
  assert.equal(select(["find", ".", "-name", "*.tmp", "-delete"]), null);
  assert.equal(select(["cargo", "run"]), null);
  assert.equal(select(["rm", "-rf", "build"]), null);
});

test("runtime stack frames collapse while application frames stay", () => {
  const lines = [
    "Error: boom",
    "    at handler (/repo/src/api.ts:10:5)",
    "    at Layer.handle (/repo/node_modules/express/lib/router/layer.js:95:5)",
    "    at next (/repo/node_modules/express/lib/router/route.js:149:13)",
    "    at Route.dispatch (/repo/node_modules/express/lib/router/route.js:119:3)",
    "    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)",
  ];
  const out = collapseFrames(lines);
  assert.ok(out.includes("    at handler (/repo/src/api.ts:10:5)"));
  assert.ok(out.some((l) => /… 4 runtime frames/.test(l)));
  assert.equal(out.length, 3);
});

test("compacted diff keeps every changed line and still applies", (t) => {
  const home = mkdtempSync(join(tmpdir(), "leanrelay-diff-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) =>
    execFileSync("git", ["-C", home, ...args], { env, encoding: "utf8" });
  git("init", "-q");
  const before = Array.from({ length: 200 }, (_, i) => "line " + i);
  writeFileSync(join(home, "a.txt"), before.join("\n") + "\n");
  writeFileSync(join(home, "b.txt"), "keep\n");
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
  const after = [...before];
  after.splice(0, 1, "first changed");
  after[50] = "changed 50";
  after.splice(120, 3);
  after.splice(150, 0, "inserted a", "inserted b");
  after.push("appended");
  writeFileSync(join(home, "a.txt"), after.join("\n") + "\n");
  writeFileSync(join(home, "c.txt"), "new file\nsecond\n");
  rmSync(join(home, "b.txt"));
  git("add", "-N", "c.txt");
  const raw = git("diff");
  const compact = compactDiff(raw.trimEnd().split("\n"));
  assert.ok(compact);
  const changed = (text) =>
    text
      .split("\n")
      .filter((l) => /^[+-]/.test(l) && !/^(?:\+\+\+|---) /.test(l));
  assert.deepEqual(changed(compact.text), changed(raw));
  // Turn "=== path (+n -m)" headers back into patch headers and apply.
  const patch = [];
  let file = null,
    mode = "";
  for (const l of compact.text.split("\n")) {
    const m = /^=== (\S+) \(\+\d+ -\d+\)$/.exec(l);
    if (m) {
      file = m[1];
      mode = "";
      patch.push("diff --git a/" + file + " b/" + file);
      continue;
    }
    if (/^(?:new|deleted) file mode/.test(l)) mode = l;
    if (l.startsWith("@@") && file) {
      patch.push(
        "--- " + (mode.startsWith("new") ? "/dev/null" : "a/" + file),
        "+++ " + (mode.startsWith("deleted") ? "/dev/null" : "b/" + file),
      );
      file = null;
    }
    patch.push(l);
  }
  git("reset", "-q", "--hard");
  rmSync(join(home, "c.txt"), { force: true });
  writeFileSync(join(home, "p.diff"), patch.join("\n"));
  const check = spawnSync("git", ["-C", home, "apply", "--check", "p.diff"], {
    env,
    encoding: "utf8",
  });
  assert.equal(check.status, 0, check.stderr + "\n" + patch.join("\n"));
  git("apply", "p.diff");
  assert.equal(
    readFileSync(join(home, "a.txt"), "utf8"),
    after.join("\n") + "\n",
  );
});

test("a failing build keeps every warning, and stderr stays on stderr", () => {
  const lint = Array.from(
    { length: 24 },
    (_, i) =>
      "  " +
      (i + 1) +
      ":7  warning  'x" +
      i +
      "' is assigned a value but never used  no-unused-vars",
  );
  const stdout = [
    "src/a.js",
    ...lint.slice(0, 6),
    "",
    "src/b.js",
    ...lint.slice(6, 12),
    "",
    "src/c.js",
    ...lint.slice(12, 18),
    "",
    "src/d.js",
    ...lint.slice(18),
    "",
    "✖ 24 problems (0 errors, 24 warnings)",
    "ESLint found too many warnings (maximum: 0).",
  ].join("\n");
  const s = select(["eslint", "--max-warnings", "0", "."]);
  const failing = s.filter.apply(
    { argv: [], stdout, stderr: "", exit: 1 },
    s.cmd,
  );
  for (const line of lint) assert.ok(failing.text.includes(line.trim()), line);
  const passing = s.filter.apply(
    { argv: [], stdout, stderr: "", exit: 0 },
    s.cmd,
  );
  assert.match(passing.text, /repeated warnings omitted/);
  const cargo = select(["cargo", "build"]);
  const r = cargo.filter.apply(
    {
      argv: [],
      stdout: "",
      stderr:
        Array.from(
          { length: 30 },
          (_, i) => "   Compiling dep" + i + " v1.0.0",
        ).join("\n") +
        "\nerror[E0308]: mismatched types\n  --> src/main.rs:2:5\n",
      exit: 101,
    },
    cargo.cmd,
  );
  assert.match(r.stderr, /error\[E0308\]: mismatched types/);
  assert.doesNotMatch(r.text, /E0308/);
});

test("log lines with failure evidence are never clipped and clipping is lossy", () => {
  const s = select(["journalctl", "-u", "api"]);
  const causes = [
    "certificate expired",
    "connection refused by upstream",
    "disk quota exceeded",
    "schema mismatch on orders",
    "lock wait timeout",
    "dns lookup failed",
    "token signature invalid",
    "out of memory in worker",
  ];
  const lines = causes.map(
    (c, i) =>
      "api worker" +
      "abcdefgh"[i] +
      " request " +
      "x".repeat(900) +
      " root cause: handshake failed: " +
      c,
  );
  const r = s.filter.apply(
    { argv: [], stdout: lines.join("\n") + "\n", stderr: "", exit: 0 },
    s.cmd,
  );
  for (const c of causes)
    assert.ok(
      r === null || r.text.includes("root cause: handshake failed: " + c),
      c,
    );
  const plain = Array.from(
    { length: 8 },
    (_, i) => "api payload " + "abcdefgh"[i] + " " + "y".repeat(900),
  );
  assert.equal(
    s.filter.apply(
      { argv: [], stdout: plain.join("\n") + "\n", stderr: "", exit: 0 },
      s.cmd,
    ).lossy,
    true,
  );
  // Repeats of one error template are counted, first and last kept, and stored in full.
  const repeated = Array.from(
    { length: 30 },
    (_, i) =>
      "10:00:" +
      String(i).padStart(2, "0") +
      " ERROR timeout after " +
      (1000 + i) +
      "ms",
  );
  const t = s.filter.apply(
    { argv: [], stdout: repeated.join("\n") + "\n", stderr: "", exit: 0 },
    s.cmd,
  );
  assert.match(t.text, /\[×30 similar\]/);
  assert.ok(t.text.includes(repeated.at(-1)));
  assert.equal(t.lossy, true);
});

test("hook compaction recognizes output-viewing pipelines and nothing riskier", async () => {
  const { producingCommand } = await import("../../dist/hook.js");
  const ok = {
    "npm test 2>&1 | tail -40": ["npm", "test"],
    "cd src && npm test 2>&1 | head -n 50": ["npm", "test"],
    "git diff | cat": ["git", "diff"],
    "pytest -q": ["pytest", "-q"],
  };
  for (const [command, argv] of Object.entries(ok))
    assert.deepEqual(producingCommand(command), argv, command);
  for (const command of [
    "npm test > out.txt",
    "npm test; rm -rf x",
    "npm test | grep fail",
    "npm test && npm run build",
    "echo $(whoami)",
    "npm test 2>/dev/null",
    "npm test | tail -f",
  ])
    assert.equal(producingCommand(command), null, command);
});

test("Docker builds keep critical lines and entire failed steps across streams", () => {
  const s = select(["docker", "--context", "default", "build", "."]);
  assert.equal(s.filter.name, "build");
  assert.equal(select(["docker", "image", "build", "."]).filter.name, "build");
  assert.equal(select(["docker", "buildx", "build", "."]).filter.name, "build");
  assert.equal(select(["docker", "run", "build"]), null);
  const progress = "#2 transferring context: 1.2kB";
  const failedProgress = "#7 downloading package metadata";
  const warning = "#3 [internal] WARNING: check the build";
  const r = s.filter.apply(
    {
      argv: [],
      stdout: [progress, failedProgress, warning, "#7 0.2 command output"].join(
        "\n",
      ),
      stderr: "#7 [5/6] RUN npm test\n#7 ERROR: exit status 1\n#8 DONE 0.1s\n",
      exit: 1,
    },
    s.cmd,
  );
  assert.ok(!r.text.includes(progress));
  assert.ok(r.text.includes(failedProgress));
  assert.ok(r.text.includes(warning));
  assert.ok(r.text.includes("#7 0.2 command output"));
  assert.ok(r.stderr.includes("#7 [5/6] RUN npm test"));
  assert.ok(r.stderr.includes("#7 ERROR: exit status 1"));
  assert.ok(!r.stderr.includes("#8 DONE"));
  assert.equal(r.lossy, true);
  assert.equal(
    s.filter.apply(
      { argv: [], stdout: "custom output\n", stderr: "", exit: 0 },
      s.cmd,
    ),
    null,
  );
});
