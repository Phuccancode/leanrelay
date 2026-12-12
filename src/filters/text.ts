// Shared, deterministic text helpers for output filters.
// Every helper is lossless with respect to the lines it keeps: it may drop or
// count lines, but it never rewrites the content of a kept diagnostic line.

const ANSI =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text: string) {
  return text.replace(ANSI, "");
}

/** Split into lines, keeping only the final frame of carriage-return progress bars. */
export function toLines(text: string) {
  const out = stripAnsi(text).replace(/\r\n/g, "\n").split("\n");
  if (out.at(-1) === "") out.pop();
  return out.map((line) => {
    const cut = line.lastIndexOf("\r");
    return cut < 0 ? line : line.slice(cut + 1);
  });
}

/** Collapse runs of identical consecutive lines into one line plus a repeat count. */
export function collapseRuns(lines: string[], min = 3) {
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j++;
    const n = j - i;
    if (n >= min) out.push(lines[i] + "  [×" + n + "]");
    else for (let k = i; k < j; k++) out.push(lines[k]);
    i = j;
  }
  return out;
}

/** Drop runs of blank lines down to a single blank line and trim the ends. */
export function squeezeBlank(lines: string[]) {
  const out: string[] = [];
  for (const line of lines) {
    if (!line.trim() && (!out.length || !out.at(-1)!.trim())) continue;
    out.push(line);
  }
  while (out.length && !out.at(-1)!.trim()) out.pop();
  return out;
}

/** Shorten a single very long line (minified bundles, base64) around its start. */
export function clipLine(line: string, max = 240) {
  if (line.length <= max) return line;
  return line.slice(0, max) + " …[+" + (line.length - max) + " chars]";
}

/** Keep the head and tail of a list, replacing the middle with a count marker. */
export function headTail<T>(
  items: T[],
  head: number,
  tail: number,
  marker: (n: number) => T,
) {
  if (items.length <= head + tail + 1) return items;
  return [
    ...items.slice(0, head),
    marker(items.length - head - tail),
    ...items.slice(items.length - tail),
  ];
}

// Lines that carry failure evidence in any language or tool. A filter must
// never drop a line matching this pattern.
export const CRITICAL =
  /\b(?:error|errors|fail(?:ed|ure|ures|ing)?|panic(?:ked)?|exception|traceback|assert(?:ion)?|expected|received|actual|fatal|segfault|abort(?:ed)?|denied|cannot|can't|unable|undefined reference|not found|timeout|timed out|warning|warn|deprecated|vulnerab\w*|conflict)\b|^\s*(?:E\s|>\s|at\s|File\s"|--> |\^+|~+\^)|✗|✘|×|❌|FAIL|ERR!|^\s*\d+\)\s/i;

export function isCritical(line: string) {
  return CRITICAL.test(line);
}

export function plural(n: number, word: string) {
  return n + " " + word + (n === 1 ? "" : "s");
}

// Stack frames that belong to the language runtime or third-party packages.
const RUNTIME_FRAME = [
  /^\s+at (?:.*\()?(?:node:|internal\/|.*[\\/]node_modules[\\/])/,
  /^\s+at (?:java\.|javax\.|jdk\.|sun\.|kotlin\.|org\.junit\.|org\.gradle\.)/,
  /^\s+File ".*(?:[\\/]site-packages[\\/]|[\\/]dist-packages[\\/]|[\\/]lib[\\/]python\d[\d.]*[\\/]|<frozen )/,
  /^\s+\d+: (?:std::|core::|alloc::|rust_begin_unwind|__rust|test::|<.* as core::)/,
  /^\s+(?:\/usr\/local\/go\/src\/|\$GOROOT\/src\/)|^runtime\.\w+/,
];

function isRuntimeFrame(line: string) {
  return RUNTIME_FRAME.some((re) => re.test(line));
}

/**
 * Collapse runs of three or more runtime/library stack frames into one counted
 * line. Application frames, which point at the code under test, are kept.
 * A Python frame's source line and a Rust frame's "at" line travel with it.
 */
export function collapseFrames(lines: string[]) {
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    let j = i,
      frames = 0;
    while (j < lines.length && isRuntimeFrame(lines[j])) {
      const indent = lines[j].search(/\S/);
      j++;
      frames++;
      // Attached continuation line (deeper indentation, not itself a frame).
      if (
        j < lines.length &&
        !isRuntimeFrame(lines[j]) &&
        lines[j].search(/\S/) > indent &&
        /^\s+(?:at \/|\S)/.test(lines[j]) &&
        !/^\s+at [\w.<]/.test(lines[j]) &&
        !/^\s+File "/.test(lines[j])
      )
        j++;
    }
    if (frames >= 3) {
      out.push(lines[i].match(/^\s*/)![0] + "… " + frames + " runtime frames");
      i = j;
    } else {
      out.push(lines[i]);
      i++;
    }
  }
  return out;
}
