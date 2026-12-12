// Structured data and log filters.
// JSON: whitespace is removed (lossless) and long arrays are sampled: the
// first items, the last item and every item that looks like an error or an
// outlier are kept, with an explicit count of omitted items.
// Logs: lines are reduced to templates (numbers, hex ids, timestamps masked)
// and repeated templates are counted; error and warning lines are always kept.
import type { Compact, Filter, Run } from "./types.js";
import { budget } from "./budget.js";
import { clipLine, isCritical, toLines } from "./text.js";

const ARRAY_HEAD = 3;

function looksAnomalous(item: unknown) {
  const text = JSON.stringify(item) ?? "";
  return /"(?:error|errors|failure|exception|fatal)"\s*:|"(?:status|state|conclusion|level)"\s*:\s*"(?:error|failed|failure|fatal|critical|cancelled|timed_out)"|"status(?:Code)?"\s*:\s*[45]\d\d\b/i.test(
    text,
  );
}

function shape(item: unknown) {
  return item && typeof item === "object" && !Array.isArray(item)
    ? Object.keys(item).sort().join(",")
    : typeof item;
}

/** Recursively sample long arrays and clip very long strings. */
export function crush(
  value: unknown,
  depth = 0,
): { value: unknown; dropped: number } {
  if (typeof value === "string" && value.length > 400)
    return {
      value: value.slice(0, 400) + "…[+" + (value.length - 400) + " chars]",
      dropped: 1,
    };
  if (Array.isArray(value)) {
    let dropped = 0;
    if (value.length <= ARRAY_HEAD + 3 || depth > 6) {
      const items = value.map((v) => crush(v, depth + 1));
      return {
        value: items.map((i) => i.value),
        dropped: items.reduce((n, i) => n + i.dropped, 0),
      };
    }
    const common = new Map<string, number>();
    for (const v of value)
      common.set(shape(v), (common.get(shape(v)) ?? 0) + 1);
    const keep = new Set<number>();
    for (let i = 0; i < ARRAY_HEAD; i++) keep.add(i);
    keep.add(value.length - 1);
    let extra = 0;
    value.forEach((v, i) => {
      // Rare shapes and error-like items are kept, up to a bound.
      if (
        extra < 10 &&
        !keep.has(i) &&
        (looksAnomalous(v) ||
          common.get(shape(v))! <= Math.max(1, value.length * 0.05))
      ) {
        keep.add(i);
        extra++;
      }
    });
    const out: unknown[] = [];
    let gap = 0;
    for (let i = 0; i < value.length; i++) {
      if (!keep.has(i)) {
        gap++;
        continue;
      }
      if (gap) out.push("…" + gap + " items omitted");
      dropped += gap;
      gap = 0;
      const c = crush(value[i], depth + 1);
      dropped += c.dropped;
      out.push(c.value);
    }
    if (gap) out.push("…" + gap + " items omitted");
    dropped += gap;
    return { value: out, dropped };
  }
  if (value && typeof value === "object") {
    let dropped = 0;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const c = crush(v, depth + 1);
      dropped += c.dropped;
      out[k] = c.value;
    }
    return { value: out, dropped };
  }
  return { value, dropped: 0 };
}

export function compactJson(text: string): Compact | null {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return compactJsonLines(trimmed);
  }
  const { value, dropped } = crush(parsed);
  const header = Array.isArray(parsed)
    ? "JSON array, " +
      parsed.length +
      " items" +
      (dropped ? " (sampled)" : "") +
      "\n"
    : "";
  return { text: header + JSON.stringify(value) + "\n", lossy: dropped > 0 };
}

/** Newline-delimited JSON: sample like an array. */
function compactJsonLines(text: string): Compact | null {
  const rows: unknown[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      return null;
    }
  }
  const { value, dropped } = crush(rows);
  return {
    text:
      "JSON lines, " +
      rows.length +
      " records\n" +
      (value as unknown[]).map((v) => JSON.stringify(v)).join("\n") +
      "\n",
    lossy: dropped > 0,
  };
}

function template(line: string) {
  return line
    .replace(
      /\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\b/g,
      "<ts>",
    )
    .replace(/\b\d\d:\d\d:\d\d(?:[.,]\d+)?\b/g, "<t>")
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      "<uuid>",
    )
    .replace(/\b(?:0x)?[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/\d+(?:\.\d+)?/g, "<n>");
}

export function compactLog(text: string): Compact | null {
  let clipped = false;
  // Lines carrying failure evidence are never shortened.
  const lines = toLines(text).map((l) => {
    if (isCritical(l)) return l;
    const c = clipLine(l, 400);
    if (c !== l) clipped = true;
    return c;
  });
  const counts = new Map<string, number>();
  for (const l of lines)
    counts.set(template(l), (counts.get(template(l)) ?? 0) + 1);
  const printed = new Map<string, number>();
  const out: string[] = [];
  for (const line of lines) {
    const t = template(line),
      n = counts.get(t)!;
    const seen = printed.get(t) ?? 0;
    printed.set(t, seen + 1);
    // Unique lines are kept; for a repeated template keep the first and last
    // occurrence, and annotate the first one with the total count.
    if (n === 1) out.push(line);
    else if (seen === 0) out.push(line + "  [×" + n + " similar]");
    else if (seen === n - 1 && isCritical(line)) out.push(line);
  }
  const fitted = budget(out, 150, { after: 2 });
  if (!fitted) return null;
  return {
    text: fitted.join("\n") + "\n",
    lossy:
      clipped ||
      fitted.length < lines.length ||
      fitted.join("\n") !== lines.join("\n"),
  };
}

export const dataFilter: Filter = {
  name: "data",
  stderr: false,
  match: (c) =>
    (c.program === "curl" &&
      !c.args.some((a) =>
        /^-[a-zA-Z]*[oO]$|^--output$|^--remote-name/.test(a),
      )) ||
    (c.program === "gh" && (c.args.includes("--json") || c.sub === "api")) ||
    (c.program === "kubectl" &&
      ["get", "logs", "describe"].includes(c.sub ?? "")) ||
    (c.program === "docker" && ["inspect", "logs"].includes(c.sub ?? "")) ||
    (c.program === "docker" && c.sub === "compose" && c.rest[0] === "logs") ||
    c.program === "journalctl" ||
    c.program === "jq",
  apply(run: Run, cmd) {
    if (run.exit !== 0) return null;
    const json = compactJson(run.stdout);
    if (json) return json;
    const isLog =
      cmd.sub === "logs" ||
      cmd.program === "journalctl" ||
      cmd.rest[0] === "logs";
    return isLog ? compactLog(run.stdout) : null;
  },
};
