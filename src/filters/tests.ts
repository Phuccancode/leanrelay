// Test-runner filter. Policy: drop only lines that a runner prints for a
// PASSING test or for progress/boilerplate; every other line is kept. Failure
// blocks, assertion diffs, stack frames, warnings and summaries therefore
// survive by construction, whatever reporter produced them.
import type { Command, Compact, Filter, Run } from "./types.js";
import { budget } from "./budget.js";
import { collapseFrames, collapseRuns, squeezeBlank, toLines } from "./text.js";

const PASS: RegExp[] = [
  /^\s*(?:✔|✓|√)\s/, // node:test spec, jest, vitest, mocha
  /^\s*ok \d+ - /, // TAP
  /^\s*# Subtest: /, // TAP subtest headers
  /^\s*▶\s/, // node:test suite start
  /^\s*PASS\s+\S/, // jest per-file pass header
  /^\s*test \S.* \.\.\. (?:ok|ignored)$/, // cargo test
  /^\s*--- PASS: /, // go test
  /^=== (?:RUN|PAUSE|CONT|NAME)\s/, // go test -v
  /^\?\s+\S+\s+\[no test files\]$/, // go test
  /^\S+::\S+ PASSED(?:\s+\[\s*\d+%\])?$/, // pytest -v
  /^(?:\S+\.py\s+)?[.sx]+\s*(?:\[\s*\d+%\])?$/, // pytest progress dots (no F/E)
  /^\s*running 0 tests$/, // cargo, empty doc-test crates
  /^\s*test result: ok\. 0 passed; 0 failed;/, // cargo, empty crates
  /^\s+(?:Compiling|Checking|Downloaded|Downloading|Fresh|Blocking|Locking|Updating|Adding|Documenting)\s+\S+(?:\s+v\d\S*)?(?:\s+\(.*\))?$/, // cargo progress
  /^\s+Running\s+(?:unittests\s|tests\/|benches\/|examples\/|`)/, // cargo
  /^\s+Doc-tests\s+\S+$/, // cargo
  /^\s+Finished\s.*target\(s\) in /, // cargo
  /^(?:platform |rootdir: |configfile: |plugins: |cachedir: |cacheprovider|collecting \.\.\.|collected \d+ items?$)/, // pytest header
  /^=+ test session starts =+$/, // pytest header
  /^> \S+@\S+ [\w:.-]+(?: \S+)?$/, // npm script banner
  /^\s*RUN\s+v\d+\.\d+/, // vitest banner
];

// TAP YAML diagnostic block for a passing test: indented "---" … "..." block.
function dropPassingTapBlocks(lines: string[]) {
  const out: string[] = [];
  let skipping = false,
    lastOk = false;
  for (const line of lines) {
    if (skipping) {
      if (/^\s*\.\.\.$/.test(line)) skipping = false;
      continue;
    }
    if (lastOk && /^\s*---$/.test(line)) {
      skipping = true;
      lastOk = false;
      continue;
    }
    lastOk = /^\s*ok \d+ - /.test(line);
    out.push(line);
  }
  return out;
}

// Jest prints a "PASS file" header followed (in verbose mode) by the passing
// test tree and console output of that file. Everything up to the next file
// header or the summary belongs to the passing file.
function dropJestPassBlocks(lines: string[]) {
  const out: string[] = [];
  let inPass = false;
  for (const line of lines) {
    if (/^\s*(?:PASS|FAIL)\s+\S/.test(line) || /^Test Suites:/.test(line))
      inPass = /^\s*PASS\s/.test(line);
    if (inPass && !/^\s*PASS\s/.test(line)) continue;
    out.push(line);
  }
  return out;
}

export function compactTestOutput(text: string, exit: number) {
  let lines = toLines(text);
  const total = lines.length;
  if (lines.some((l) => /^\s*ok \d+ - /.test(l)))
    lines = dropPassingTapBlocks(lines);
  if (
    lines.some((l) => /^\s*PASS\s+\S/.test(l)) &&
    lines.some((l) => /^Test Suites:/.test(l))
  )
    lines = dropJestPassBlocks(lines);
  // npm prints the script command on the line after its banner.
  lines = lines.filter(
    (line, i, all) =>
      !PASS.some((re) => re.test(line)) &&
      !(/^> /.test(line) && i > 0 && /^> \S+@\S+ /.test(all[i - 1])),
  );
  lines = squeezeBlank(collapseRuns(collapseFrames(lines)));
  const fitted = budget(lines, exit === 0 ? 60 : 400, { after: 3 });
  if (!fitted) return null;
  return { lines: fitted, total };
}

const RUNNERS = new Set([
  "jest",
  "vitest",
  "mocha",
  "pytest",
  "py.test",
  "ava",
  "tap",
  "playwright",
]);

function isTestCommand(c: Command) {
  if (RUNNERS.has(c.program))
    return c.program !== "vitest" || c.sub !== "watch";
  if (["npm", "pnpm", "yarn", "bun"].includes(c.program))
    return (
      c.sub === "test" ||
      c.sub === "t" ||
      (c.sub === "run" && /^test(?::|$)/.test(c.rest[0] ?? ""))
    );
  if (c.program === "node") return c.args.includes("--test");
  if (c.program === "cargo") return c.sub === "test" || c.sub === "nextest";
  if (c.program === "go") return c.sub === "test";
  if (c.program === "make") return ["test", "check"].includes(c.sub ?? "");
  if (c.program === "deno" || c.program === "bun") return c.sub === "test";
  return false;
}

export const testFilter: Filter = {
  name: "test",
  stderr: true,
  match: isTestCommand,
  apply(run: Run): Compact | null {
    const out = compactTestOutput(run.stdout, run.exit);
    const err = compactTestOutput(run.stderr, run.exit);
    if (!out || !err) return null;
    const kept = out.lines.length + err.lines.length;
    // A failing run with nothing left to show would hide why it failed.
    if (!kept && run.exit !== 0) return null;
    const text = out.lines.length
      ? out.lines.join("\n") + "\n"
      : err.lines.length
        ? ""
        : "(all tests passed; per-test lines omitted)\n";
    return {
      text,
      stderr: err.lines.length ? err.lines.join("\n") + "\n" : "",
      lossy: kept < out.total + err.total,
    };
  },
};
