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
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = resolve("dist/cli.js");

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "leanrelay-plugin-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    LEANRELAY_HOME: join(home, "state"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const repo = join(home, "repo"),
    plain = join(home, "plain");
  mkdirSync(repo);
  mkdirSync(plain);
  execFileSync("git", ["init", "-q", repo], { env });
  const run = (args, { cwd = repo, input = "", extra = {} } = {}) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd,
      input,
      env: { ...env, ...extra },
      encoding: "utf8",
    });
  const enablePlugin = () => {
    mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
    writeFileSync(
      join(env.CLAUDE_CONFIG_DIR, "settings.json"),
      JSON.stringify({ enabledPlugins: { "leanrelay@leanrelay": true } }),
    );
  };
  return { home, env, repo, plain, run, enablePlugin };
}

const payload = (cwd, event, extra = {}) =>
  JSON.stringify({ session_id: "p-1", cwd, hook_event_name: event, ...extra });

test("plugin hooks enable themselves only inside a git repository, never the home folder", (t) => {
  const { home, repo, plain, run, env } = fixture(t);
  const hook = (dir, event, extra) =>
    run(["hook", "--agent", "claude", "--event", event, "--auto"], {
      cwd: dir,
      input: payload(dir, event, extra),
      extra: { CLAUDE_PROJECT_DIR: dir },
    });
  assert.equal(hook(repo, "SessionStart", { source: "startup" }).status, 0);
  assert.equal(run(["status", "--project", repo]).status, 0);
  assert.equal(hook(plain, "SessionStart", { source: "startup" }).status, 0);
  assert.equal(run(["status", "--project", plain], { cwd: plain }).status, 3);
  execFileSync("git", ["init", "-q", home], { env });
  const atHome = hook(home, "SessionStart", { source: "startup" });
  assert.equal(atHome.status, 0);
  assert.equal(atHome.stdout, "");
  assert.equal(run(["status", "--project", home], { cwd: home }).status, 3);
  // Once registered, the plugin hook injects the handoff like a project hook.
  run(["checkpoint", "--stdin"], {
    input: JSON.stringify({
      goal: "Ship plugin",
      completed: [],
      pending: ["Record demo"],
      decisions: [],
      verification: [],
      refs: [],
    }),
  });
  assert.match(
    JSON.parse(hook(repo, "SessionStart", { source: "resume" }).stdout)
      .hookSpecificOutput.additionalContext,
    /Ship plugin\n  pending: Record demo/,
  );
});

test("with the plugin enabled, setup skips Claude Code and old project hooks stay quiet", (t) => {
  const { repo, run, enablePlugin } = fixture(t);
  assert.equal(run(["setup", "--agents", "claude,codex", "--yes"]).status, 0);
  const hooks = JSON.parse(
    readFileSync(join(repo, ".claude", "settings.local.json"), "utf8"),
  ).hooks;
  run(["checkpoint", "--stdin"], {
    input: JSON.stringify({
      goal: "Ship",
      completed: [],
      pending: [],
      decisions: [],
      verification: [],
      refs: [],
    }),
  });
  const projectHook = () =>
    spawnSync("sh", ["-c", hooks.SessionStart[0].hooks[0].command], {
      input: payload(repo, "SessionStart", { source: "startup" }),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: join(repo, ".."),
        CLAUDE_CONFIG_DIR: join(repo, "..", ".claude"),
      },
    });
  assert.match(projectHook().stdout, /Ship/);
  enablePlugin();
  assert.equal(projectHook().stdout, "");
  assert.equal(run(["uninstall", "--yes"]).status, 0);
  const plan = JSON.parse(
    run(["setup", "--agents", "claude,codex", "--dry-run"]).stdout,
  ).data.files;
  assert.ok(plan.some((f) => f.endsWith(".codex/hooks.json")));
  assert.ok(
    !plan.some((f) => f.includes(".claude") || f.endsWith(".mcp.json")),
  );
  assert.equal(existsSync(join(repo, ".mcp.json")), false);
});

test("the plugin MCP server explains itself outside a git repository", async (t) => {
  const { plain, env } = fixture(t);
  const client = new Client({ name: "plugin-test", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp", "--auto"],
      cwd: plain,
      env: { ...env, CLAUDE_PROJECT_DIR: plain },
    }),
  );
  t.after(() => client.close());
  assert.equal((await client.listTools()).tools.length, 4);
  const r = await client.callTool({ name: "recall", arguments: {} });
  assert.match(r.content[0].text, /not active in this folder/);
});
