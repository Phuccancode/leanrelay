import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
test("passthrough corpus preserves byte streams, exit codes and one invocation", (t) => {
  const home = mkdtempSync(join(tmpdir(), "leanrelay-streams-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home },
    cli = resolve("dist/cli.js");
  const run = (args, input) =>
    spawnSync(process.execPath, [cli, ...args], {
      input,
      env,
      cwd: home,
      maxBuffer: 8 * 1024 * 1024,
    });
  assert.equal(run(["init"]).status, 0);
  const script = join(home, "stream.mjs"),
    counter = join(home, "calls");
  writeFileSync(
    script,
    `import fs from 'node:fs';fs.appendFileSync(process.argv[2],"1");process.stdout.write(fs.readFileSync(0));process.stderr.write("stack: fixture.test:3\\n");process.exitCode=Number(process.argv[3]);`,
  );
  const cases = [
    Buffer.from("PASS suite\n".repeat(100)),
    Buffer.from("FAIL unit\nError: missing field\n    at fixture.test:3"),
    Buffer.from(JSON.stringify([...Array(50).fill("same"), "rare outlier"])),
    Buffer.from("log\n  multiline\nquyết định\n"),
    Buffer.from([0, 255, 254, 13, 10]),
    Buffer.from("Bearer syntheticCanaryOnly\n"),
    Buffer.alloc(4194305, 0x41),
  ];
  for (const [i, buf] of cases.entries()) {
    const code = i === 1 ? 1 : 0,
      r = run(
        ["exec", "--", process.execPath, script, counter, String(code)],
        buf,
      );
    assert.equal(r.status, code);
    assert.deepEqual(r.stdout, buf);
    assert.equal(r.stderr.toString(), "stack: fixture.test:3\n");
  }
  assert.equal(readFileSync(counter, "utf8").length, cases.length);
});
