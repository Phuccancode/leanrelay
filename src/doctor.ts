import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { project, stateHome } from "./store.js";
import { Memory } from "./memory.js";
import { setup } from "./setup.js";
export function diagnose(db: DatabaseSync, root?: string) {
  db.exec("CREATE VIRTUAL TABLE temp.health USING fts5(value)");
  const home = mkdtempSync(join(tmpdir(), "leanrelay-doctor-"));
  try {
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: home,
      CLAUDE_CONFIG_DIR: home,
      DISABLE_TELEMETRY: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    let memory: Memory | undefined;
    try {
      const r = project(db, root ?? process.cwd(), false, !!root);
      memory = new Memory(db, String(r.id), String(r.root));
    } catch {
      /* Health diagnostics also work outside a registered checkout. */
    }
    const hosts = ["claude", "codex"].map((host) => {
      const probe = spawnSync(host, ["--version"], {
        env,
        cwd: home,
        timeout: 3000,
        encoding: "utf8",
        maxBuffer: 8192,
      });
      let registration = "project unavailable";
      if (memory) {
        try {
          registration = setup(memory, stateHome(), host, false, false).files
            .length
            ? "setup available"
            : "managed";
        } catch {
          registration = "conflict or unsafe configuration";
        }
      }
      const version =
        probe.status === 0
          ? (probe.stdout.match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0] ?? null)
          : null;
      const hooks = memory
        ? existsSync(
            join(
              stateHome(),
              "install-" + memory.pid + "-" + host + ".hooks.json",
            ),
          )
          ? host === "claude"
            ? "installed; active after workspace trust"
            : "installed; review and trust each hook in /hooks"
          : "not installed"
        : "project unavailable";
      return { host, version, registration, hooks, trust: "unknown" };
    });
    return {
      sqlite: db.prepare("SELECT sqlite_version() AS version").get()?.version,
      fts5: true,
      schema: db.prepare("PRAGMA user_version").get()?.user_version,
      directoryMode: (statSync(stateHome()).mode & 0o777).toString(8),
      node: process.version,
      hosts,
      filter: "builtin",
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
