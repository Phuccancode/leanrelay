import { isCritical } from "./text.js";

/**
 * Fit lines into a line budget without ever dropping a critical line.
 * Critical lines keep `after` following lines of context (code frames, stack
 * frames, expected/received pairs). Remaining room goes to the head and tail.
 * Returns null when the critical evidence alone exceeds `hard`, in which case
 * the caller must pass the raw output through.
 */
export function budget(
  lines: string[],
  max: number,
  { hard = 800, after = 2 }: { hard?: number; after?: number } = {},
): string[] | null {
  if (lines.length <= max) return lines;
  const keep = new Array<boolean>(lines.length).fill(false);
  let kept = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!isCritical(lines[i])) continue;
    for (let j = i; j <= Math.min(lines.length - 1, i + after); j++) {
      if (!keep[j]) kept++;
      keep[j] = true;
    }
  }
  if (kept > hard) return null;
  const room = Math.max(0, max - kept);
  const head = Math.ceil(room * 0.4);
  let tail = room - head;
  for (let i = 0, h = head; i < lines.length && h > 0; i++)
    if (!keep[i]) {
      keep[i] = true;
      h--;
    }
  for (let i = lines.length - 1; i >= 0 && tail > 0; i--)
    if (!keep[i]) {
      keep[i] = true;
      tail--;
    }
  const out: string[] = [];
  let gap = 0;
  for (let i = 0; i < lines.length; i++) {
    if (keep[i]) {
      if (gap) out.push("… " + gap + " lines omitted");
      gap = 0;
      out.push(lines[i]);
    } else gap++;
  }
  if (gap) out.push("… " + gap + " lines omitted");
  return out;
}
