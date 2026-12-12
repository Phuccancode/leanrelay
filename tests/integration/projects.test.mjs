import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("isolates same-name roots and rejects unregistered and symlinked roots", (t) => {
  const home = mkdtempSync(join(tmpdir(), "leanrelay-scope-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      env: { HOME: home, PATH: process.env.PATH },
      cwd: home,
      encoding: "utf8",
    });
  const roots = ["a/repo", "b/repo", "unknown"].map((x) => join(home, x));
  for (const root of roots) mkdirSync(root, { recursive: true });
  const ids = roots
    .slice(0, 2)
    .map((root) => JSON.parse(run("init", "--root", root).stdout).data.id);
  assert.notEqual(...ids);
  assert.equal(
    JSON.parse(run("status", "--project", roots[0]).stdout).data.id,
    ids[0],
  );
  assert.equal(run("status", "--project", roots[2]).status, 3);
  symlinkSync(roots[0], join(home, "alias"));
  assert.equal(run("status", "--project", join(home, "alias")).status, 4);
  assert.equal(JSON.parse(run("doctor").stdout).data.fts5, true);
});

test("independent worktrees and simultaneous CLI writers", async (t) => {
  const { execFileSync, execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const home = mkdtempSync(join(tmpdir(), "leanrelay-tree-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH };
  const first = join(home, "primary"),
    second = join(home, "linked");
  execFileSync("git", ["init", "-q", first], { env });
  execFileSync(
    "git",
    [
      "-C",
      first,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-qm",
      "init",
      "--allow-empty",
    ],
    { env },
  );
  execFileSync(
    "git",
    ["-C", first, "worktree", "add", "-q", "--detach", second],
    { env },
  );
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const init = async (cwd) =>
    JSON.parse(
      (await promisify(execFile)(process.execPath, [cli, "init"], { cwd, env }))
        .stdout,
    ).data.id;
  const a = await init(first);
  const ids = await Promise.all([first, second, second, first].map(init));
  assert.equal(ids[0], a);
  assert.equal(ids[3], a);
  assert.equal(ids[1], ids[2]);
  assert.notEqual(ids[1], a);
});
