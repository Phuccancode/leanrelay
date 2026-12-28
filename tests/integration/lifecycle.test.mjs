import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Memory } from "../../dist/memory.js";
import { setup } from "../../dist/setup.js";
import { DatabaseSync } from "node:sqlite";
import { parse } from "smol-toml";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "leanrelay-test-")),
    root = join(home, "repo"),
    state = join(home, "state");
  mkdirSync(root);
  const env = { HOME: home, PATH: process.env.PATH, LEANRELAY_HOME: state };
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const run = (args, input) =>
    spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
      env,
      cwd: root,
      input,
      encoding: "utf8",
    });
  const init = JSON.parse(run(["init", "--root", root]).stdout).data;
  return { root, home, state, env, run, id: init.id };
}

test("installer preserves user configuration, ownership and dry-run", (t) => {
  const { root, state, id } = fixture(t),
    db = new DatabaseSync(join(state, "state.sqlite"));
  t.after(() => db.close());
  const m = new Memory(db, id, root),
    hosts = "claude,codex";
  mkdirSync(join(root, ".codex"));
  const claude = join(root, ".mcp.json"),
    codex = join(root, ".codex", "config.toml");
  writeFileSync(
    claude,
    JSON.stringify({ mcpServers: { user: { command: "other" } } }),
  );
  writeFileSync(codex, '# keep\nmodel = "user"\n');
  setup(m, state, hosts, false, false);
  assert.ok(!readFileSync(claude, "utf8").includes("leanrelay"));
  setup(m, state, hosts, false, true);
  assert.deepEqual(setup(m, state, hosts, false, true).files, []);
  assert.equal(
    parse(readFileSync(codex, "utf8")).mcp_servers.leanrelay.args.at(-1),
    root,
  );
  setup(m, state, hosts, true, true);
  assert.deepEqual(JSON.parse(readFileSync(claude)), {
    mcpServers: { user: { command: "other" } },
  });
  assert.equal(readFileSync(codex, "utf8"), '# keep\nmodel = "user"\n');
});

test("explicit exec offloads recognized status and preserves unknown exits and stderr", (t) => {
  const { root, env, run, home } = fixture(t);
  execFileSync("git", ["init", "-q", root], { env });
  for (let i = 0; i < 110; i++)
    writeFileSync(join(root, "fixture-" + i + ".txt"), "data");
  const native = execFileSync("git", ["status", "--short"], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  const wrapped = run(["exec", "--", "git", "status", "--short"]);
  assert.equal(wrapped.status, 0);
  assert.ok(wrapped.stdout.length < native.length / 2);
  const id = wrapped.stdout.match(/artifact show ([a-f\d]{8})\]/)[1];
  assert.equal(
    JSON.parse(run(["artifact", "show", id, "--limit", "4096"]).stdout).data
      .text,
    native,
  );
  assert.equal(
    JSON.parse(run(["artifact", "search", "fixture"]).stdout).data.items[0].id,
    id,
  );
  const failed = run([
    "exec",
    "--",
    process.execPath,
    "-e",
    'console.error("critical");process.exit(17)',
  ]);
  assert.equal(failed.status, 17);
  assert.match(failed.stderr, /critical/);
  assert.equal(
    run(["exec", "--", "leanrelay-missing-program-fixture"]).status,
    127,
  );
  const signal = run([
    "exec",
    "--",
    process.execPath,
    "-e",
    'process.kill(process.pid,"SIGTERM")',
  ]);
  assert.equal(signal.status, 143);
  const exported = join(home, "out.json");
  run(["export", "--out", exported]);
  assert.ok(existsSync(exported));
  assert.equal(run(["export", "--out", exported]).status, 5);
});

test("test output drops passing noise and keeps failure evidence verbatim", (t) => {
  const { root, env } = fixture(t);
  const cli = resolve("dist/cli.js");
  const runner = join(root, "pytest");
  const verbose =
    Array.from({ length: 120 }, (_, i) => "PASS suite" + i).join("\n") + "\n";
  writeFileSync(runner, '#!/bin/sh\ncat output.txt\nexit "$FIXTURE_EXIT"\n', {
    mode: 0o700,
  });
  const run = (status) =>
    spawnSync(process.execPath, [cli, "exec", "--", "pytest", "-q"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...env,
        PATH: root + ":" + env.PATH,
        FIXTURE_EXIT: String(status),
      },
    });
  writeFileSync(join(root, "output.txt"), verbose);
  assert.match(
    run(0).stdout,
    /^\(all tests passed[^\n]*\n\[leanrelay test: .*artifact show [a-f\d]{8}\]\n$/,
  );
  // A failing run with only passing-looking lines keeps its raw output.
  const fail = run(1);
  assert.equal(fail.stdout, verbose);
  assert.equal(fail.status, 1);
  // Failure evidence and warnings are kept verbatim; passing lines are dropped.
  const failing =
    verbose +
    "FAILED tests/test_x.py::test_rate - assert 1 == 2\nwarning: unexpected result\n";
  writeFileSync(join(root, "output.txt"), failing);
  const compact = run(1);
  assert.equal(compact.status, 1);
  assert.match(
    compact.stdout,
    /FAILED tests\/test_x.py::test_rate - assert 1 == 2/,
  );
  assert.match(compact.stdout, /warning: unexpected result/);
  assert.doesNotMatch(compact.stdout, /PASS suite/);
});

test("docker build compacts progress in exec while preserving failure and artifact", (t) => {
  const { root, env } = fixture(t);
  const cli = resolve("dist/cli.js");
  writeFileSync(
    join(root, "docker"),
    '#!/bin/sh\nprintf "called\\n" >> calls\ncat output.txt >&2\nexit "$FIXTURE_EXIT"\n',
    { mode: 0o700 },
  );
  const progress = "#1 transferring context: 123.4kB\n".repeat(100);
  const failure =
    "#2 [2/2] RUN npm test\n#2 ordinary command output\n#2 ERROR: build failed\n";
  const stderr = progress + failure;
  writeFileSync(join(root, "output.txt"), stderr);
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...env,
        PATH: root + ":" + env.PATH,
        FIXTURE_EXIT: "9",
      },
    });
  const result = run("exec", "--", "docker", "build", ".");
  assert.equal(result.status, 9);
  assert.equal(readFileSync(join(root, "calls"), "utf8"), "called\n");
  assert.ok(result.stderr.includes(failure));
  assert.doesNotMatch(result.stderr, /transferring context/);
  const id = (result.stdout + result.stderr).match(
    /artifact show ([a-f\d]{8})\]/,
  )[1];
  assert.equal(
    JSON.parse(
      run("artifact", "show", id, "--stream", "stderr", "--limit", "4096")
        .stdout,
    ).data.text,
    stderr,
  );
});
