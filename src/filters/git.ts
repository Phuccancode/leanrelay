// Git output filters. Invariants: every changed (+/-) diff line is kept, every
// path that git reports as changed is either listed or counted per directory.
import type { Command, Compact, Filter, Run } from "./types.js";
import { toLines, plural } from "./text.js";

const STATUS_LIMIT = 40;

function dirOf(path: string) {
  const i = path.replace(/\/$/, "").indexOf("/");
  return i < 0 ? "." : path.slice(0, i) + "/";
}

/** Summarize paths beyond the listing limit by top-level directory. */
function overflow(paths: string[]) {
  const counts = new Map<string, number>();
  for (const p of paths) counts.set(dirOf(p), (counts.get(dirOf(p)) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([d, n]) => d + " " + n)
    .join(", ");
}

const STATUS_NAMES: Record<string, string> = {
  M: "modified",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  U: "unmerged",
  T: "typechange",
  "?": "untracked",
  "!": "ignored",
};

function shortStatus(lines: string[]): Compact | null {
  const groups = new Map<string, string[]>();
  let branch: string | null = null;
  for (const line of lines) {
    if (line.startsWith("## ")) {
      branch = line;
      continue;
    }
    const m = /^([ MADRCUT?!])([ MADRCUT?!]) (.+)$/.exec(line);
    if (!m) return null;
    const key =
      m[1] === "?" || m[1] === "!"
        ? STATUS_NAMES[m[1]]
        : [
            m[1] !== " " ? "staged " + STATUS_NAMES[m[1]] : "",
            m[2] !== " " ? STATUS_NAMES[m[2]] : "",
          ]
            .filter(Boolean)
            .join(" + ");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(m[3]);
  }
  const total = [...groups.values()].reduce((n, g) => n + g.length, 0);
  if (total <= STATUS_LIMIT) return null;
  const out = branch ? [branch] : [];
  let budget = STATUS_LIMIT;
  for (const [key, paths] of groups) {
    const shown = paths.slice(0, Math.max(5, Math.min(paths.length, budget)));
    budget -= shown.length;
    out.push(key + " (" + paths.length + "):");
    for (const p of shown) out.push("  " + p);
    if (shown.length < paths.length)
      out.push(
        "  … " +
          (paths.length - shown.length) +
          " more by dir: " +
          overflow(paths.slice(shown.length)),
      );
  }
  return { text: out.join("\n") + "\n", lossy: true };
}

function longStatus(lines: string[]): Compact | null {
  const out: string[] = [];
  let section: string[] = [],
    dropped = 0;
  const flush = () => {
    if (section.length > STATUS_LIMIT / 2) {
      const extra = section.slice(STATUS_LIMIT / 2);
      out.push(...section.slice(0, STATUS_LIMIT / 2));
      out.push(
        "\t… " +
          extra.length +
          " more by dir: " +
          overflow(extra.map((l) => l.replace(/^\t(?:[a-z ]+:\s+)?/, ""))),
      );
      dropped += extra.length;
    } else out.push(...section);
    section = [];
  };
  for (const line of lines) {
    if (line.startsWith("\t")) {
      section.push(line);
      continue;
    }
    flush();
    // Advice lines such as (use "git add <file>..." to ...) carry no state.
    if (/^\s+\(use "git /.test(line) || /^\s+\(commit or discard/.test(line)) {
      dropped++;
      continue;
    }
    if (!line.trim()) {
      dropped++;
      continue;
    }
    out.push(line);
  }
  flush();
  if (!dropped) return null;
  return { text: out.join("\n") + "\n", lossy: true };
}

function status(run: Run, cmd: Command): Compact | null {
  if (cmd.rest.some((a) => /^--porcelain=v2|^-z$|^--null$/.test(a)))
    return null;
  const lines = toLines(run.stdout);
  const short = cmd.rest.some((a) =>
    /^(?:-s|--short|--porcelain(?:=v1)?|-sb|-bs)$/.test(a),
  );
  return short ? shortStatus(lines) : longStatus(lines);
}

type Hunk = { o: number; n: number; tail: string; body: string[] };

/** Re-split one hunk so that it keeps `context` unchanged lines around changes, with exact headers. */
function trimHunk(h: Hunk, context: number) {
  const change = h.body.map((l) => l[0] === "+" || l[0] === "-");
  const keep = h.body.map((l, i) => {
    if (change[i] || l[0] === "\\") return true;
    for (let d = 1; d <= context; d++)
      if (change[i - d] || change[i + d]) return true;
    return false;
  });
  const out: string[] = [];
  let o = h.o,
    n = h.n,
    dropped = 0,
    i = 0;
  while (i < h.body.length) {
    if (!keep[i]) {
      if (h.body[i][0] !== "+") o++;
      if (h.body[i][0] !== "-") n++;
      dropped++;
      i++;
      continue;
    }
    const startO = o,
      startN = n,
      body: string[] = [];
    let oc = 0,
      nc = 0;
    while (i < h.body.length && keep[i]) {
      const l = h.body[i];
      body.push(l);
      if (l[0] !== "+" && l[0] !== "\\") {
        oc++;
        o++;
      }
      if (l[0] !== "-" && l[0] !== "\\") {
        nc++;
        n++;
      }
      i++;
    }
    const range = (start: number, count: number) =>
      count === 1 ? String(start) : start + "," + count;
    out.push(
      "@@ -" +
        range(oc ? startO : Math.max(0, startO - 1), oc) +
        " +" +
        range(nc ? startN : Math.max(0, startN - 1), nc) +
        " @@" +
        h.tail,
      ...body,
    );
  }
  return { out, dropped };
}

/**
 * Compact a unified diff: drop index and ---/+++ header lines, fold the file
 * header into one line with a +/- count and keep `context` unchanged lines on
 * each side of every change, re-splitting hunks with exact @@ headers so the
 * result is still a well-formed diff body. Changed lines are never removed.
 */
export function compactDiff(lines: string[], context = 2): Compact | null {
  const out: string[] = [];
  let dropped = 0,
    hunk: Hunk | null = null,
    header = -1,
    plus = 0,
    minus = 0;
  const flushHunk = () => {
    if (!hunk) return;
    const t = trimHunk(hunk, context);
    out.push(...t.out);
    dropped += t.dropped;
    hunk = null;
  };
  const flushFile = () => {
    flushHunk();
    if (header >= 0) out[header] += " (+" + plus + " -" + minus + ")";
    header = -1;
    plus = minus = 0;
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flushFile();
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      header = out.length;
      out.push(
        "=== " +
          (m ? (m[1] === m[2] ? m[2] : m[1] + " → " + m[2]) : line.slice(11)),
      );
      dropped++;
      continue;
    }
    const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (at && header >= 0) {
      flushHunk();
      hunk = { o: Number(at[1]), n: Number(at[2]), tail: at[3], body: [] };
      continue;
    }
    if (hunk && /^[ +\-\\]/.test(line)) {
      (hunk as Hunk).body.push(line);
      if (line[0] === "+") plus++;
      if (line[0] === "-") minus++;
      continue;
    }
    if (hunk && line === "") {
      // An empty context line printed without its leading space.
      (hunk as Hunk).body.push(" ");
      continue;
    }
    flushHunk();
    if (
      header >= 0 &&
      /^(?:index [0-9a-f]+\.\.[0-9a-f]+|--- (?:a\/|\/dev\/null)|\+\+\+ (?:b\/|\/dev\/null)|similarity index|rename from|rename to)/.test(
        line,
      )
    ) {
      dropped++;
      continue;
    }
    out.push(line);
  }
  flushFile();
  if (!dropped) return null;
  return { text: out.join("\n") + "\n", lossy: true };
}

function diff(run: Run, cmd: Command): Compact | null {
  if (
    cmd.rest.some((a) =>
      /^(?:--stat|--shortstat|--numstat|--name-only|--name-status|--raw|--summary|--word-diff.*|--color-words|-z|--check|--no-patch|-s|--format.*|--pretty.*|--oneline)$/.test(
        a,
      ),
    ) &&
    cmd.sub !== "show"
  )
    return null;
  const lines = toLines(run.stdout);
  if (!lines.some((l) => l.startsWith("diff --git "))) return null;
  return compactDiff(lines);
}

function log(run: Run, cmd: Command): Compact | null {
  if (
    cmd.rest.some((a) =>
      /^(?:-p|--patch|--stat|--oneline|--graph|--format.*|--pretty.*|-z|--name-only|--name-status|-L.*)$/.test(
        a,
      ),
    )
  )
    return null;
  const lines = toLines(run.stdout);
  const commits: string[] = [];
  let current: {
    sha: string;
    author: string;
    date: string;
    subject: string;
    body: number;
  } | null = null;
  const push = () => {
    if (current)
      commits.push(
        current.sha +
          " " +
          current.date +
          " " +
          current.author +
          ": " +
          current.subject +
          (current.body ? " (+" + plural(current.body, "body line") + ")" : ""),
      );
  };
  for (const line of lines) {
    const c = /^commit ([0-9a-f]{7,64})/.exec(line);
    if (c) {
      push();
      current = {
        sha: c[1].slice(0, 9),
        author: "",
        date: "",
        subject: "",
        body: 0,
      };
      continue;
    }
    if (!current) return null;
    const a = /^Author:\s+(.*?)\s*(?:<[^>]*>)?$/.exec(line);
    if (a) {
      current.author = a[1];
      continue;
    }
    const d = /^(?:Date|AuthorDate):\s+(.*)$/.exec(line);
    if (d) {
      const parsed = new Date(d[1]);
      current.date = isNaN(+parsed) ? d[1] : parsed.toISOString().slice(0, 10);
      continue;
    }
    if (/^Merge:\s/.test(line) || /^Commit(?:Date)?:\s/.test(line)) continue;
    if (line.startsWith("    ")) {
      const text = line.slice(4);
      if (!current.subject) current.subject = text;
      else if (text.trim() && !/^[\w-]+: .+$/.test(text.trim())) current.body++;
      continue;
    }
    if (line.trim()) return null;
  }
  push();
  if (!commits.length) return null;
  const shown = commits.slice(0, 50);
  if (commits.length > shown.length)
    shown.push("… " + (commits.length - shown.length) + " older commits");
  return { text: shown.join("\n") + "\n", lossy: true };
}

export const gitFilter: Filter = {
  name: "git",
  stderr: false,
  match: (c) =>
    c.program === "git" &&
    ["status", "diff", "show", "log"].includes(c.sub ?? ""),
  apply(run, cmd) {
    if (run.exit !== 0) return null;
    if (cmd.sub === "status") return status(run, cmd);
    if (cmd.sub === "log") return log(run, cmd);
    return diff(run, cmd);
  },
};

// Transfer progress printed by git push/pull/fetch/clone (on stderr).
const TRANSFER =
  /^(?:remote: )?(?:Enumerating objects|Counting objects|Compressing objects|Writing objects|Receiving objects|Resolving deltas|Unpacking objects|Delta compression using|Total \d+ \(delta|Updating files|Checking out files|Filtering content):?/;

export const gitRemoteFilter: Filter = {
  name: "git",
  stderr: true,
  match: (c) =>
    c.program === "git" &&
    ["push", "pull", "fetch", "clone"].includes(c.sub ?? ""),
  apply(run) {
    const keep = (text: string) =>
      toLines(text).filter((l) => l.trim() && !TRANSFER.test(l));
    const out = keep(run.stdout),
      err = keep(run.stderr);
    return {
      text: out.length
        ? out.join("\n") + "\n"
        : err.length
          ? ""
          : "(transfer completed)\n",
      stderr: err.length ? err.join("\n") + "\n" : "",
      lossy: true,
    };
  },
};
