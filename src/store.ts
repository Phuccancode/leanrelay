import { config } from "./config.js";
import { searchTerms } from "./recall.js";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join, resolve, basename } from "node:path";
import { lstatSync, mkdirSync, realpathSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";

export class Failure extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export const SCHEMA = 2;

/** Package version, read once from package.json. */
export const VERSION: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

/** Apply pending migrations inside the caller's transaction. */
export function migrate(db: DatabaseSync) {
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  for (let v = version + 1; v <= SCHEMA; v++)
    db.exec(
      readFileSync(
        new URL(
          "../migrations/" + String(v).padStart(3, "0") + ".sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
  if (version >= 1 && version < 2) {
    // Records written before v2 gain identifier sub-tokens for search.
    const update = db.prepare(
      "UPDATE memories SET search_terms=? WHERE rowid=?",
    );
    for (const row of db
      .prepare("SELECT rowid,topic,content FROM memories")
      .all())
      update.run(searchTerms(row.topic + " " + row.content), row.rowid);
  }
}

export function stateHome() {
  return resolve(process.env.LEANRELAY_HOME ?? join(homedir(), ".leanrelay"));
}
export function openStore() {
  process.umask(0o077);
  const home = stateHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const dir = lstatSync(home);
  if (
    realpathSync(home) !== home ||
    !dir.isDirectory() ||
    dir.uid !== process.getuid?.() ||
    dir.mode & 0o077
  )
    throw new Failure(4, "Unsafe state directory");
  for (const file of [
    "state.sqlite",
    "state.sqlite-shm",
    "state.sqlite-wal",
    "state.sqlite-journal",
    "config.json",
  ]) {
    const stat = lstatSync(join(home, file), { throwIfNoEntry: false });
    if (
      stat &&
      (!stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== dir.uid ||
        stat.mode & 0o077)
    )
      throw new Failure(4, "Unsafe state file");
  }
  config(home);
  const db = new DatabaseSync(join(home, "state.sqlite"));
  try {
    db.exec(
      "PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; BEGIN IMMEDIATE",
    );
    const version = Number(
      db.prepare("PRAGMA user_version").get()?.user_version,
    );
    if (version > SCHEMA) throw new Failure(5, "Unsupported schema version");
    if (version > 0 && version < SCHEMA) {
      // Keep a restorable copy before changing an existing schema.
      db.exec("COMMIT");
      const backup = join(
        home,
        "state-v" + version + "-" + Date.now() + ".sqlite",
      );
      db.prepare("VACUUM INTO ?").run(backup);
      db.exec("BEGIN IMMEDIATE");
    }
    migrate(db);
    db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function project(
  db: DatabaseSync,
  path: string,
  register: boolean,
  explicit: boolean,
) {
  const dir = realpathSync(path);
  if (dir !== resolve(path) || !lstatSync(dir).isDirectory())
    throw new Failure(4, "Project path must be a canonical directory");
  let root = dir;
  const git = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
    timeout: 2000,
  });
  if (!explicit && git.status === 0) root = realpathSync(git.stdout.trimEnd());
  if (register) {
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO projects VALUES (?,?,?,?,?) ON CONFLICT(root) DO UPDATE SET last_seen=excluded.last_seen",
    ).run(randomUUID(), root, basename(root), now, now);
  }
  const item =
    explicit || git.status === 0
      ? db.prepare("SELECT id,root,name FROM projects WHERE root=?").get(root)
      : db
          .prepare(
            "SELECT id,root,name FROM projects WHERE root=? OR substr(?,1,length(rtrim(root,'/'))+1)=rtrim(root,'/')||'/' ORDER BY length(root) DESC LIMIT 1",
          )
          .get(dir, dir);
  if (item) return item;
  throw new Failure(3, "Project is unregistered");
}
