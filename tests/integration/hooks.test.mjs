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

// Payload shapes follow the Claude Code and Codex hook references recorded in
// docs/compatibility.md. They are fixtures, not captures of a live session.
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "leanrelay-hooks-")),
    root = join(home, "repo"),
    state = join(home, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    LEANRELAY_HOME: state,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  execFileSync("git", ["init", "-q", root], { env });
  writeFileSync(join(root, "src", "auth.ts"), "export {}\n");
  const cli = (args, input) =>
    spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
      env,
      cwd: root,
      input,
      encoding: "utf8",
    });
  assert.equal(cli(["init", "--root", root]).status, 0);
  return { home, root, state, env, cli };
}

function installed(path) {
  return JSON.parse(readFileSync(path, "utf8")).hooks;
}

function runHook(env, group, payload) {
  const started = performance.now();
  const r = spawnSync("sh", ["-c", group.hooks[0].command], {
    env: { PATH: env.PATH, HOME: env.HOME },
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
  });
  return { ...r, ms: performance.now() - started };
}

test("setup installs owned hook groups beside user hooks and uninstalls them exactly", (t) => {
  const { root, cli } = fixture(t);
  mkdirSync(join(root, ".claude"));
  mkdirSync(join(root, ".codex"));
  const claude = join(root, ".claude", "settings.local.json"),
    codex = join(root, ".codex", "hooks.json");
  const userClaude = {
    permissions: { allow: ["Bash(npm test)"] },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user" }] }] },
  };
  writeFileSync(claude, JSON.stringify(userClaude));
  const dry = JSON.parse(
    cli(["setup", "--agents", "claude,codex", "--hooks", "--dry-run"]).stdout,
  ).data;
  assert.ok(dry.files.includes(claude) && dry.files.includes(codex));
  assert.deepEqual(JSON.parse(readFileSync(claude, "utf8")), userClaude);
  assert.equal(
    cli([
      "setup",
      "--agents",
      "claude,codex",
      "--hooks",
      "--compact-output",
      "--apply",
    ]).status,
    0,
  );
  const hooks = installed(claude);
  assert.equal(hooks.Stop.length, 2);
  assert.deepEqual(hooks.Stop[0], userClaude.hooks.Stop[0]);
  assert.match(hooks.PostToolUse[0].hooks[0].command, / --compact$/);
  assert.deepEqual(Object.keys(installed(codex)).sort(), [
    "PostToolUse",
    "SessionStart",
    "Stop",
    "UserPromptSubmit",
  ]);
  assert.doesNotMatch(JSON.stringify(installed(codex)), /--compact/);
  // Reapplying the same plan changes nothing.
  assert.deepEqual(
    JSON.parse(
      cli([
        "setup",
        "--agents",
        "claude,codex",
        "--hooks",
        "--compact-output",
        "--apply",
      ]).stdout,
    ).data.files,
    [],
  );
  assert.equal(
    cli(["uninstall", "--agents", "claude,codex", "--apply"]).status,
    0,
  );
  assert.deepEqual(JSON.parse(readFileSync(claude, "utf8")), userClaude);
  assert.equal(existsSync(codex), false);
});

test("Claude hooks inject the handoff, gated facts and compact successful Bash output", (t) => {
  const { root, cli, env } = fixture(t);
  assert.equal(
    cli([
      "setup",
      "--agents",
      "claude",
      "--hooks",
      "--compact-output",
      "--apply",
    ]).status,
    0,
  );
  const hooks = installed(join(root, ".claude", "settings.local.json"));
  const base = {
    session_id: "s-1",
    transcript_path: "/tmp/t.jsonl",
    cwd: root,
    permission_mode: "default",
  };
  cli(
    ["memory", "add", "--kind", "decision", "--topic", "auth"],
    "Refresh tokens rotate through Redis in refreshAccessToken",
  );
  cli(
    ["checkpoint", "--stdin"],
    JSON.stringify({
      goal: "Harden auth",
      completed: [],
      pending: ["Run integration tests"],
      decisions: [],
      verification: [],
      refs: ["src/auth.ts"],
    }),
  );

  const start = runHook(env, hooks.SessionStart[0], {
    ...base,
    hook_event_name: "SessionStart",
    source: "startup",
  });
  assert.equal(start.status, 0);
  const context = JSON.parse(start.stdout).hookSpecificOutput;
  assert.equal(context.hookEventName, "SessionStart");
  assert.match(
    context.additionalContext,
    /handoff \([^)]*\): Harden auth\n  pending: Run integration tests/,
  );

  const prompt = {
    ...base,
    hook_event_name: "UserPromptSubmit",
    prompt: "Please fix the refresh token rotation in redis",
  };
  const first = runHook(env, hooks.UserPromptSubmit[0], prompt);
  assert.match(
    JSON.parse(first.stdout).hookSpecificOutput.additionalContext,
    /decision\/auth/,
  );
  // A fact is injected once per session; trivial and unrelated prompts add nothing.
  assert.equal(runHook(env, hooks.UserPromptSubmit[0], prompt).stdout, "");
  assert.equal(
    runHook(env, hooks.UserPromptSubmit[0], {
      ...prompt,
      prompt: "ok continue",
    }).stdout,
    "",
  );
  assert.equal(
    runHook(env, hooks.UserPromptSubmit[0], {
      ...prompt,
      session_id: "s-2",
      prompt: "what is the weather like in Hanoi today",
    }).stdout,
    "",
  );

  const verbose =
    Array.from(
      { length: 200 },
      (_, i) => "✔ case " + i + " passes (0.1ms)",
    ).join("\n") + "\nℹ tests 200\nℹ pass 200\nℹ fail 0\n";
  const bash = {
    ...base,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_use_id: "toolu_1",
    tool_input: { command: "npm test", description: "Run tests" },
    tool_response: {
      stdout: verbose,
      stderr: "",
      interrupted: false,
      isImage: false,
    },
  };
  const compacted = runHook(env, hooks.PostToolUse[0], bash);
  const out = JSON.parse(compacted.stdout).hookSpecificOutput.updatedToolOutput;
  assert.deepEqual(Object.keys(out).sort(), [
    "interrupted",
    "isImage",
    "stderr",
    "stdout",
  ]);
  assert.match(out.stdout, /ℹ pass 200/);
  const id = out.stdout.match(/artifact show ([a-f\d]{8})/)[1];
  assert.equal(
    JSON.parse(
      cli(["artifact", "show", id, "--limit", "4096"]).stdout,
    ).data.text.slice(0, 40),
    verbose.slice(0, 40),
  );
  // Compound commands, failures and secret-like output are left untouched.
  assert.equal(
    runHook(env, hooks.PostToolUse[0], {
      ...bash,
      tool_use_id: "toolu_2",
      tool_input: { command: "npm test && npm run build" },
    }).stdout,
    "",
  );
  assert.equal(
    runHook(env, hooks.PostToolUse[0], {
      ...bash,
      tool_use_id: "toolu_3",
      tool_response: "Exit code 1\nFAIL",
    }).stdout,
    "",
  );
  assert.equal(
    runHook(env, hooks.PostToolUse[0], {
      ...bash,
      tool_use_id: "toolu_4",
      tool_response: {
        ...bash.tool_response,
        stdout: verbose + "password=hunter2\n",
      },
    }).stdout,
    "",
  );

  runHook(env, hooks.PostToolUse[0], {
    ...base,
    hook_event_name: "PostToolUse",
    tool_name: "Edit",
    tool_use_id: "toolu_5",
    tool_input: {
      file_path: join(root, "src", "auth.ts"),
      old_string: "a",
      new_string: "b",
    },
    tool_response: { filePath: join(root, "src", "auth.ts") },
  });
  runHook(env, hooks.PostToolUse[0], {
    ...base,
    hook_event_name: "PostToolUse",
    tool_name: "Write",
    tool_use_id: "toolu_6",
    tool_input: { file_path: "/etc/outside.conf", content: "x" },
    tool_response: {},
  });
  assert.equal(
    runHook(env, hooks.Stop[0], {
      ...base,
      hook_event_name: "Stop",
      stop_hook_active: false,
      last_assistant_message: "done",
    }).status,
    0,
  );
  const recalled = cli(["recall"]);
  assert.equal(recalled.status, 0, recalled.stderr);
  const resume = recalled.stdout;
  assert.match(
    resume,
    /later activity [^\n]*\(claude, from hooks\): edited src\/auth.ts; Bash×4 Write×1 Edit×1; 1 failed tool call\n/,
  );
  assert.doesNotMatch(resume, /outside\.conf/);
});

test("Codex hooks record apply_patch paths and ignore malformed or foreign payloads", (t) => {
  const { root, cli, env, home } = fixture(t);
  assert.equal(
    cli(["setup", "--agents", "codex", "--hooks", "--apply"]).status,
    0,
  );
  const hooks = installed(join(root, ".codex", "hooks.json"));
  const base = {
    session_id: "c-1",
    transcript_path: null,
    cwd: root,
    model: "gpt-5",
    permission_mode: "default",
  };
  const start = runHook(env, hooks.SessionStart[0], {
    ...base,
    hook_event_name: "SessionStart",
    source: "startup",
  });
  assert.equal(start.status, 0);
  assert.equal(start.stdout, "");
  const patch =
    "*** Begin Patch\n*** Update File: src/auth.ts\n@@\n-a\n+b\n*** Add File: src/new.ts\n+x\n*** End Patch\n";
  runHook(env, hooks.PostToolUse[0], {
    ...base,
    hook_event_name: "PostToolUse",
    turn_id: "t1",
    tool_name: "apply_patch",
    tool_use_id: "call_1",
    tool_input: { command: patch },
    tool_response: "Success",
  });
  runHook(env, hooks.Stop[0], {
    ...base,
    hook_event_name: "Stop",
    turn_id: "t1",
    stop_hook_active: false,
    last_assistant_message: null,
  });
  assert.match(
    cli(["recall"]).stdout,
    /last session \(from hooks[^\n]*\n  activity: edited src\/auth.ts, src\/new.ts; Edit×1/,
  );
  for (const bad of [
    "{not json",
    JSON.stringify({ ...base, cwd: home, hook_event_name: "Stop" }),
    JSON.stringify({ ...base, hook_event_name: "SessionStart" }),
  ]) {
    const r = runHook(env, hooks.Stop[0], bad);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  }
});
