// Docker BuildKit's numbered progress carries little information on success.
// Retain diagnostics and the full output of failed steps, including the
// command and its ordinary (non-error-pattern) log lines.
import type { Filter } from "./types.js";
import { isCritical, toLines } from "./text.js";

const STEP = /^(#\d+)\s/;
const STEP_HEADER = /^#\d+\s+\[/;
const PROGRESS = [
  /^#\d+\s+(?:DONE\s+[\d.]+s|CACHED)\s*$/,
  /^#\d+\s+(?:transferring (?:context|dockerfile):|downloading|extracting|unpacking)\s/i,
  /^#\d+\s+(?:resolve|sha256:[a-f\d]{64}\s+\d)/i,
  /^Sending build context to Docker daemon\s+[\d.]+\s*[kMGT]?B\s*$/,
];

export const dockerBuildFilter: Filter = {
  name: "build",
  stderr: true,
  match: (c) =>
    c.program === "docker" &&
    (c.sub === "build" ||
      ((c.sub === "buildx" || c.sub === "image") && c.rest[0] === "build")),
  apply(run) {
    const stdout = toLines(run.stdout);
    const stderr = toLines(run.stderr);
    const failedSteps = new Set<string>();
    if (run.exit !== 0) {
      for (const line of [...stdout, ...stderr]) {
        const step = STEP.exec(line)?.[1];
        if (step && /\b(?:ERROR|FAILED)\b/i.test(line)) {
          failedSteps.add(step);
        }
      }
    }

    const compact = (lines: string[]) =>
      lines.filter((line) => {
        if (isCritical(line)) return true;
        const step = STEP.exec(line)?.[1];
        if (step && failedSteps.has(step)) return true;
        // On failure retain headers even if the error is unnumbered.
        if (STEP_HEADER.test(line)) return run.exit !== 0;
        return !PROGRESS.some((pattern) => pattern.test(line));
      });

    const out = compact(stdout);
    const err = compact(stderr);
    if (out.length === stdout.length && err.length === stderr.length)
      return null;
    const join = (lines: string[]) =>
      lines.length ? lines.join("\n") + "\n" : "";
    return {
      text: join(out) || (err.length ? "" : "(only progress output)\n"),
      stderr: join(err),
      lossy: true,
    };
  },
};
