// Search and listing filters. Matches are grouped by file so each path is
// printed once; per-file and total caps keep the result bounded and every
// omitted match is counted. Long lines (minified files) are clipped.
import type { Command, Compact, Filter, Run } from "./types.js";
import { clipLine, toLines } from "./text.js";

const PER_FILE = 8,
  TOTAL = 120,
  FILES = 40;

const CONTEXT_FLAGS =
  /^(?:-[ABC]\d*|--(?:after|before)?-?context(?:=\d+)?|-[a-zA-Z]*[ABC]\d*)$/;

function grepLike(run: Run, cmd: Command): Compact | null {
  if (
    run.exit !== 0 ||
    cmd.args.some(
      (a) =>
        CONTEXT_FLAGS.test(a) ||
        a === "--json" ||
        a === "-c" ||
        a === "--count" ||
        a === "-l" ||
        a === "--files-with-matches" ||
        a === "-z" ||
        a === "--null",
    )
  )
    return null;
  const lines = toLines(run.stdout);
  const files = new Map<string, string[]>();
  const loose: string[] = [];
  for (const line of lines) {
    const m =
      /^(.+?):(\d+):(.*)$/.exec(line) ??
      /^([^:\s][^:]*\.[\w]+):(.*)$/.exec(line);
    if (!m) {
      loose.push(line);
      continue;
    }
    const [path, rest] =
      m.length === 4 ? [m[1], m[2] + ": " + m[3].trim()] : [m[1], m[2].trim()];
    if (!files.has(path)) files.set(path, []);
    files.get(path)!.push(rest);
  }
  if (files.size < 1 || loose.length > lines.length / 4) return null;
  const out: string[] = [];
  const total = lines.length - loose.length;
  // Every file is listed (up to FILES); the match budget is shared evenly so a
  // file with many matches cannot hide the others.
  const listed = [...files].slice(0, FILES);
  const perFile = Math.max(
    2,
    Math.min(PER_FILE, Math.floor(TOTAL / Math.max(1, listed.length))),
  );
  for (const [path, matches] of listed) {
    out.push(path + (matches.length > 1 ? " (" + matches.length + ")" : ""));
    for (const t of matches.slice(0, perFile))
      out.push("  " + clipLine(t, 200));
    if (matches.length > perFile)
      out.push("  … " + (matches.length - perFile) + " more");
  }
  const rest = [...files].slice(FILES);
  if (rest.length)
    out.push(
      "… " +
        rest.length +
        " more files with " +
        rest.reduce((n, [, m]) => n + m.length, 0) +
        " matches: " +
        rest
          .slice(0, 10)
          .map(([p]) => p)
          .join(", ") +
        (rest.length > 10 ? ", …" : ""),
    );
  out.push(...loose.slice(0, 20));
  out.unshift(total + " matches in " + files.size + " files");
  return { text: out.join("\n") + "\n", lossy: true };
}

/** Group a flat list of paths by parent directory: "dir/: a b c". */
export function groupPaths(paths: string[], limit = 300) {
  const dirs = new Map<string, string[]>();
  for (const p of paths) {
    const clean = p.replace(/^\.\//, "");
    const i = clean.replace(/\/$/, "").lastIndexOf("/");
    const dir = i < 0 ? "./" : clean.slice(0, i + 1);
    const name = i < 0 ? clean : clean.slice(i + 1);
    if (!dirs.has(dir)) dirs.set(dir, []);
    dirs.get(dir)!.push(name);
  }
  const out: string[] = [];
  let names = 0,
    omitted = 0;
  for (const [dir, list] of dirs) {
    if (names >= limit) {
      omitted += list.length;
      continue;
    }
    const take = list.slice(0, Math.max(10, limit - names));
    names += take.length;
    out.push(
      dir +
        " (" +
        list.length +
        "): " +
        take.join("  ") +
        (take.length < list.length
          ? "  … +" + (list.length - take.length)
          : ""),
    );
    omitted += list.length - take.length;
  }
  if (omitted) out.push("… " + omitted + " more paths omitted");
  return { lines: out, omitted };
}

function pathList(run: Run): Compact | null {
  if (run.exit !== 0) return null;
  const lines = toLines(run.stdout).filter((l) => l.length);
  if (lines.some((l) => /\s{2,}|^total \d+|^[dl-][rwx-]{9}/.test(l)))
    return null;
  const { lines: out } = groupPaths(lines);
  return {
    text: lines.length + " paths\n" + out.join("\n") + "\n",
    lossy: true,
  };
}

function tree(run: Run): Compact | null {
  if (run.exit !== 0) return null;
  const lines = toLines(run.stdout);
  if (lines.length <= 120) return null;
  const summary = lines.filter((l) =>
    /^\d+ director(?:y|ies), \d+ files?$/.test(l),
  );
  return {
    text:
      [
        ...lines.slice(0, 100),
        "… " + (lines.length - 100 - summary.length) + " more entries",
        ...summary,
      ].join("\n") + "\n",
    lossy: true,
  };
}

const DESTRUCTIVE_FIND = /^-(?:exec|execdir|ok|okdir|delete|fprint\w*|fls)$/;

export const searchFilter: Filter = {
  name: "search",
  stderr: false,
  match: (c) =>
    ["grep", "egrep", "rg", "ag", "ack"].includes(c.program) ||
    (c.program === "git" && c.sub === "grep") ||
    (c.program === "find" && !c.args.some((a) => DESTRUCTIVE_FIND.test(a))) ||
    ["fd", "fdfind"].includes(c.program) ||
    (c.program === "git" && c.sub === "ls-files") ||
    c.program === "tree",
  apply(run, cmd) {
    if (cmd.program === "tree") return tree(run);
    if (
      ["find", "fd", "fdfind"].includes(cmd.program) ||
      cmd.sub === "ls-files"
    )
      return pathList(run);
    return grepLike(run, cmd);
  },
};
