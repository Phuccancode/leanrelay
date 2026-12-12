// Build, lint and package-install filters. Errors are always kept. Repeated
// warnings of the same kind keep their first occurrences and are then counted.
import type { Command, Compact, Filter, Run } from "./types.js";
import { budget } from "./budget.js";
import { collapseFrames, collapseRuns, squeezeBlank, toLines } from "./text.js";

const NOISE: RegExp[] = [
  // cargo / rustc progress
  /^\s+(?:Compiling|Checking|Downloaded|Downloading|Fresh|Blocking|Locking|Updating|Adding|Documenting|Packaging|Verifying|Archiving|Unpacking|Installing|Replacing)\s+\S+(?:\s+v\d\S*)?(?:\s+\(.*\))?$/,
  /^\s+Downloaded \d+ crates?/,
  // npm / pnpm / yarn progress and notices
  /^npm (?:notice|http fetch|timing|sill|verb)\b/,
  /^(?:Progress: resolved|Packages: [+-]|\+{5,}|-{5,}$|Already up to date|Lockfile is up to date|Done in \d)/,
  /^(?:\[\d\/\d\] |info (?:No lockfile|There appears|fsevents)|➤ YN0000: [│┌└])/,
  /^> \S+@\S+ [\w:.-]+(?: \S+)?$/,
  // pip / uv
  /^\s*(?:Collecting|Downloading|Using cached|Requirement already satisfied|Obtaining|Preparing metadata|Building wheels? for|Created wheel for|Stored in directory|Installing collected packages|Resolved \d+ packages|Prepared \d+ packages|Audited \d+ packages|Installed \d+ packages in)\b/,
  /^\s*[━─╸╺]+/,
  // generic bundlers
  /^\s*(?:transforming|rendering chunks|computing gzip size)\b/i,
];

/** Group lines that start a new warning block by their normalized header. */
function dedupeWarnings(lines: string[]) {
  const seen = new Map<string, number>();
  const out: string[] = [];
  let skipping = false,
    skipped = 0;
  for (const line of lines) {
    // eslint stylish: "  12:5  warning  message  rule-name" (one line each)
    const lint = /^\s+\d+:\d+\s+warning\s+.+?\s{2,}([\w/@-]+)$/.exec(line);
    // rustc / clippy / gcc style block header: "warning: message" or "warning[code]: …"
    const block = /^warning(?:\[[\w-]+\])?: /i.test(line);
    if (lint || block) {
      const key = lint
        ? "eslint " + lint[1]
        : line
            .replace(/`[^`]*`/g, "`_`")
            .replace(/'[^']*'/g, "'_'")
            .replace(/\d+/g, "N");
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      if (n > 2) {
        skipped++;
        skipping = block;
        continue;
      }
      skipping = false;
      out.push(line);
      continue;
    }
    // Continuation lines of a skipped warning block are indented or blank.
    if (skipping && (line === "" || /^\s/.test(line) || /^\d+\s*\|/.test(line)))
      continue;
    skipping = false;
    out.push(line);
  }
  const repeated = [...seen].filter(([, n]) => n > 2);
  if (repeated.length)
    out.push(
      "… " +
        skipped +
        " repeated warnings omitted: " +
        repeated
          .slice(0, 6)
          .map(([k, n]) => k.slice(0, 80) + " ×" + n)
          .join("; "),
    );
  return out;
}

/** npm WARN deprecated lines are counted instead of listed. */
function countDeprecations(lines: string[]) {
  const deprecated = lines.filter((l) =>
    /^npm (?:WARN|warn) deprecated /.test(l),
  );
  if (deprecated.length < 3) return lines;
  const names = deprecated.map(
    (l) => l.replace(/^npm (?:WARN|warn) deprecated /, "").split(":")[0],
  );
  return [
    ...lines.filter((l) => !/^npm (?:WARN|warn) deprecated /.test(l)),
    "npm WARN deprecated ×" +
      deprecated.length +
      ": " +
      names.slice(0, 12).join(", ") +
      (names.length > 12 ? ", …" : ""),
  ];
}

export function compactBuildOutput(text: string, exit: number) {
  let lines = toLines(text);
  const total = lines.length;
  lines = lines.filter((l) => !NOISE.some((re) => re.test(l)));
  // On a failing run every warning may be the cause: nothing is deduplicated.
  if (exit === 0) lines = dedupeWarnings(countDeprecations(lines));
  lines = squeezeBlank(collapseRuns(collapseFrames(lines)));
  const fitted = budget(lines, exit === 0 ? 50 : 300, { after: 4 });
  return fitted ? { lines: fitted, total } : null;
}

const BUILD: Record<string, (c: Command) => boolean> = {
  cargo: (c) =>
    [
      "build",
      "check",
      "clippy",
      "doc",
      "install",
      "fetch",
      "update",
      "b",
      "c",
    ].includes(c.sub ?? ""),
  go: (c) =>
    ["build", "vet", "mod", "install", "generate"].includes(c.sub ?? ""),
  tsc: () => true,
  eslint: () => true,
  ruff: () => true,
  mypy: () => true,
  pyright: () => true,
  make: (c) =>
    c.sub === undefined || ["all", "build", "lint", "compile"].includes(c.sub),
  npm: (c) =>
    ["install", "i", "ci", "update", "audit", "outdated", "ls"].includes(
      c.sub ?? "",
    ) ||
    (c.sub === "run" &&
      /^(?:build|lint|typecheck|check|compile)(?::|$)/.test(c.rest[0] ?? "")),
  pnpm: (c) =>
    [
      "install",
      "i",
      "add",
      "update",
      "up",
      "build",
      "lint",
      "typecheck",
    ].includes(c.sub ?? "") ||
    (c.sub === "run" &&
      /^(?:build|lint|typecheck|check)(?::|$)/.test(c.rest[0] ?? "")),
  yarn: (c) =>
    c.sub === undefined ||
    ["install", "add", "build", "lint", "typecheck"].includes(c.sub) ||
    (c.sub === "run" &&
      /^(?:build|lint|typecheck|check)(?::|$)/.test(c.rest[0] ?? "")),
  bun: (c) => ["install", "add", "build"].includes(c.sub ?? ""),
  pip: (c) => ["install", "download", "wheel"].includes(c.sub ?? ""),
  pip3: (c) => ["install", "download", "wheel"].includes(c.sub ?? ""),
  uv: (c) => ["sync", "pip", "add", "lock"].includes(c.sub ?? ""),
  gradle: () => true,
  gradlew: () => true,
  mvn: () => true,
  dotnet: (c) => ["build", "restore", "publish"].includes(c.sub ?? ""),
  next: (c) => c.sub === "build",
  vite: (c) => c.sub === "build",
  webpack: () => true,
};

export const buildFilter: Filter = {
  name: "build",
  stderr: true,
  match: (c) => !!BUILD[c.program]?.(c),
  apply(run: Run): Compact | null {
    const out = compactBuildOutput(run.stdout, run.exit);
    const err = compactBuildOutput(run.stderr, run.exit);
    if (!out || !err) return null;
    const text =
      out.lines.length || !err.lines.length ? out.lines.join("\n") + "\n" : "";
    return {
      text: text === "\n" ? "(only progress output)\n" : text,
      stderr: err.lines.length ? err.lines.join("\n") + "\n" : "",
      lossy: true,
    };
  },
};
