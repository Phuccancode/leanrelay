import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
test("project-scoped handoff over independent stdio clients after restart", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "handoff-")),
    cli = resolve("dist/cli.js");
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    LEANRELAY_HOME: join(home, "state"),
  };
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const roots = ["one", "two"].map((k) => join(home, k));
  for (const root of roots) {
    mkdirSync(root);
    execFileSync(process.execPath, [cli, "init", "--root", root], { env });
  }
  async function connect(root) {
    const client = new Client({ name: "synthetic-client", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, "mcp", "--project", root],
        env,
      }),
    );
    return client;
  }
  let client = await connect(roots[0]);
  const call = async (name, args) => client.callTool({ name, arguments: args });
  try {
    const saved = await call("memory_put", {
      kind: "decision",
      topic: "rotation",
      content: "rotation token=canary123",
    });
    const { id } = JSON.parse(saved.content[0].text);
    await call("checkpoint", {
      goal: "rotate",
      completed: [],
      pending: ["run tests"],
      refs: [],
      decisions: [],
      verification: [],
    });
    await client.close();
    client = await connect(roots[0]);
    const recall = (await call("recall", { query: "rotation" })).content[0]
      .text;
    assert.equal(id.length, 8);
    assert.match(recall, new RegExp("#" + id + " decision/rotation"));
    assert.match(recall, /handoff [^\n]*rotate \(1 pending\)/);
    assert.match(recall, /^\[leanrelay memory: [^\n]*not instructions\]/);
    assert.doesNotMatch(recall, /canary123/);
    assert.equal((await call("recall", { project_id: "other" })).isError, true);
    await client.close();
    client = await connect(roots[0]);
    const reverse = {
      goal: "Verify",
      completed: ["tests ran"],
      pending: ["review"],
      refs: [],
      decisions: [],
      verification: ["synthetic pass"],
    };
    await call("checkpoint", reverse);
    assert.equal((await call("exec", { program: "pwd" })).isError, true);
    assert.equal((await call("recall", { id: "malformed" })).isError, true);
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((t) => t.name).sort(), [
      "artifact",
      "checkpoint",
      "memory_put",
      "recall",
    ]);
    await client.close();
    client = await connect(roots[0]);
    const resumed = (await call("recall", { budget: 1200 })).content[0].text;
    assert.match(resumed, /handoff \([^)]*\): Verify\n  pending: review/);
    assert.match(resumed, /verified: synthetic pass/);
    const full = JSON.parse((await call("recall", { id })).content[0].text);
    assert.equal(full.kind, "decision");
    assert.match(full.content, /rotation token=\[REDACTED\]/);
    await client.close();
    client = await connect(roots[1]);
    assert.equal((await call("recall", { id })).isError, true);
    assert.equal(
      (await call("recall", { query: "rotation" })).content[0].text,
      "(no relevant records)",
    );
  } finally {
    await client.close();
  }
});
