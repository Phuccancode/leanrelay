// Deterministic recall: query construction, relevance gate, ranking,
// staleness and compact rendering. No embeddings and no model calls.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Lowercase, strip combining marks and fold đ, matching the FTS tokenizer plus search_terms. */
export function fold(text: string) {
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase();
}

/** Split camelCase, acronym and letter/digit boundaries. */
export function camelSplit(text: string) {
  return text
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .replace(/(\p{N})(\p{L})/gu, "$1 $2");
}

/** Word tokens as unicode61 would produce them, after folding. */
export function words(text: string) {
  return fold(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * Extra index text for a memory: identifier sub-tokens and folded spellings
 * that the unicode61 tokenizer cannot derive (camelCase parts, đ → d).
 */
export function searchTerms(text: string) {
  const extra = new Set<string>();
  for (const raw of text.match(/[\p{L}\p{N}]+/gu) ?? []) {
    const split = words(camelSplit(raw)).join(" ");
    const plain = raw.toLowerCase();
    if (split !== plain) extra.add(split);
  }
  return [...extra].join(" ").slice(0, 4000);
}

const STOP = new Set(
  // English function words
  (
    "a an and are as at be been but by can could did do does for from had has have how i if in into is it its just me my no not of on or our please should so than that the their them then there these they this to too us use used using was we were what when where which who why will with would you your " +
    "about after again all also any because before being both each few further here more most much must need other over same some such only own very can't don't let lets make check look see show tell want get got go going " +
    // Vietnamese function words
    "của và là có cho các những một được trong với này đó khi thì để không đã sẽ đang như từ về ra vào lại cũng nên nhưng hay hoặc rồi vẫn mà bị theo tại sau trước nào gì ai đâu sao bạn tôi mình chúng họ ở làm hãy đi xem giúp cần muốn phải rất quá lắm hơn nhất thế nhé nha ạ đây kia vậy thử"
  )
    .split(" ")
    .map(fold),
);

export interface Term {
  /** FTS5 expression, built only from quoted letter/number tokens. */
  expr: string;
  tokens: string[];
  parts: string[];
  ident: boolean;
  prefix: boolean;
}

/** Build safe FTS terms from free text: identifiers keep their parts as a phrase. */
export function queryTerms(query: string, max = 12): Term[] {
  const out: Term[] = [];
  const seen = new Set<string>();
  for (const chunk of query
    .normalize("NFC")
    .split(/[\s,;()"'`[\]{}<>!?|=+*^~&$%]+/)) {
    const tokens = words(chunk);
    if (!tokens.length) continue;
    // The FTS tokenizer strips diacritics but keeps đ; rows written before
    // search_terms existed only carry that native spelling.
    const native = chunk
      .normalize("NFC")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
    const ident =
      (tokens.length > 1 && /[_.\/:#@-]/.test(chunk)) ||
      /\p{Ll}\p{Lu}/u.test(chunk) ||
      (/\p{L}/u.test(chunk) && /\p{N}/u.test(chunk));
    const any = (...phrases: string[]) => {
      const unique = [...new Set(phrases)].map((p) => '"' + p + '"');
      return unique.length === 1 ? unique[0] : "(" + unique.join(" OR ") + ")";
    };
    if (!ident) {
      // Plain words: each informative word becomes its own term.
      tokens.forEach((t, i) => {
        if (t.length < 2 || STOP.has(t) || seen.has(t)) return;
        seen.add(t);
        const n = native.length === tokens.length ? native[i] : t;
        out.push({
          expr: any(t, n),
          tokens: [t],
          parts: [t],
          ident: false,
          prefix: false,
        });
      });
      continue;
    }
    const key = tokens.join(" ");
    if (seen.has(key)) continue;
    seen.add(key);
    const parts = words(camelSplit(chunk));
    out.push({
      expr: any(key, native.join(" "), parts.join(" ")),
      tokens,
      parts,
      ident: true,
      prefix: false,
    });
  }
  return out.slice(0, max);
}

/** Prefix variant for long words that the project never used verbatim. */
export function prefixTerm(t: Term): Term | null {
  if (t.ident || t.tokens[0].length < 6) return null;
  const stem = t.tokens[0].slice(0, Math.max(4, t.tokens[0].length - 3));
  return {
    expr: '"' + stem + '"*',
    tokens: [stem],
    parts: [stem],
    ident: false,
    prefix: true,
  };
}

export function termMatches(t: Term, vocabulary: Set<string>, text: string[]) {
  if (t.prefix) return text.some((w) => w.startsWith(t.tokens[0]));
  return (
    t.tokens.every((w) => vocabulary.has(w)) ||
    t.parts.every((w) => vocabulary.has(w))
  );
}

export function vocabularyOf(text: string) {
  const list = [...words(text), ...words(camelSplit(text))];
  return { set: new Set(list), list };
}

/** IDF weight; very common terms in a large project carry no evidence. */
export function idf(n: number, total: number) {
  if (total >= 20 && n / total > 0.2) return 0;
  return Math.log(1 + (total - n + 0.5) / (n + 0.5));
}

export function age(iso: string, now = Date.now()) {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 90) return "now";
  if (s < 5400) return Math.round(s / 60) + "m";
  if (s < 129600) return Math.round(s / 3600) + "h";
  if (s < 1209600) return Math.round(s / 86400) + "d";
  if (s < 5184000) return Math.round(s / 604800) + "w";
  return Math.round(s / 2592000) + "mo";
}

/** Files changed between a recorded commit and the working tree, cached per commit. */
export class Changes {
  private cache = new Map<string, Set<string> | null>();
  constructor(
    readonly root: string,
    readonly head: string | null,
  ) {}
  since(commit: string | null): Set<string> | null {
    if (!commit || !this.head) return null;
    if (this.cache.has(commit)) return this.cache.get(commit)!;
    // Bound the number of git invocations per recall.
    if (this.cache.size >= 6) return null;
    const r = spawnSync(
      "git",
      ["-C", this.root, "diff", "--name-only", "--no-renames", commit, "--"],
      {
        env: { PATH: process.env.PATH },
        encoding: "utf8",
        timeout: 1500,
        maxBuffer: 1 << 20,
      },
    );
    const files =
      r.status === 0 ? new Set(r.stdout.split("\n").filter(Boolean)) : null;
    this.cache.set(commit, files);
    return files;
  }
  commitsSince(commit: string | null) {
    if (!commit || !this.head || commit === this.head) return 0;
    const r = spawnSync(
      "git",
      ["-C", this.root, "rev-list", "--count", commit + "..HEAD"],
      {
        env: { PATH: process.env.PATH },
        encoding: "utf8",
        timeout: 1000,
      },
    );
    return r.status === 0 ? Number(r.stdout.trim()) : null;
  }
  /**
   * Staleness of a record from its references: a missing file counts 1, a
   * file changed since the record's commit counts 0.5; stale at >= 0.5.
   */
  staleness(refs: string[], commit: string | null) {
    if (!refs.length) return null;
    const changed = this.since(commit);
    let score = 0;
    const missing: string[] = [],
      edited: string[] = [];
    for (const ref of refs) {
      const path = ref.replace(/:\d+(?:-\d+)?$/, "");
      if (!existsSync(join(this.root, path))) {
        score += 1;
        missing.push(path);
      } else if (changed?.has(path)) {
        score += 0.5;
        edited.push(path);
      }
    }
    if (score / refs.length < 0.5) return null;
    return missing.length
      ? "missing " + missing.join(", ")
      : "changed " + edited.join(", ");
  }
}
