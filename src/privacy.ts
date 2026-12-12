import { z } from "zod";
// Secret detection. Token formats below are public, documented prefixes and
// shapes, written independently for LeanRelay. Redaction runs before any
// storage, indexing, logging or export. It is best effort: unknown formats
// can still slip through, which is why output containing secret-like text is
// never stored by the exec wrapper.
const R = "[REDACTED]";
type Rule = [RegExp, string];

const RULES: Rule[] = [
  // PEM / PGP private key blocks, including a truncated block at the end.
  [
    /-----BEGIN [^-\r\n]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY(?: BLOCK)?-----|$)/gi,
    R,
  ],
  // Provider tokens with a distinctive prefix.
  [
    /\b(?:sk-(?:ant-|proj-|svcacct-|admin-)?[\w-]{8,}|gh[pousr]_\w{8,}|github_pat_\w{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[abeprs]-[\w-]{10,}|xapp-\d-[\w-]{10,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,}|AIza[\w-]{35}|ya29\.[\w-]{20,}|gl(?:pat|dt|rt|ptt|ft|cbt|oas)-[\w-]{20,}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36}|dckr_pat_[\w-]{20,}|lin_api_[A-Za-z0-9]{40}|SG\.[\w-]{22}\.[\w-]{43}|shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}|pypi-[\w-]{50,}|do[opr]_v1_[a-f0-9]{64}|dapi[a-f0-9]{32}|hv[sb]\.[\w-]{24,}|nvapi-[\w-]{40,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|pplx-[A-Za-z0-9]{40,}|sntr[yu]s_[\w=-]{40,}|glsa_\w{32,}|PMAK-[a-f0-9]{24}-[a-f0-9]{34}|pul-[a-f0-9]{40}|dp\.pt\.[A-Za-z0-9]{40,}|ATATT[\w=-]{40,})/g,
    R,
  ],
  // JSON Web Tokens.
  [/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/g, R],
  // Webhook URLs that embed their secret.
  [/https:\/\/hooks\.slack\.com\/services\/[\w/]+/gi, R],
  [
    /https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/gi,
    R,
  ],
  // HTTP authorization and cookies.
  [
    /(\bAuthorization:\s*(?:Bearer|Basic|Token|Digest)?\s*)[\w.~+/=-]{8,}/gi,
    "$1" + R,
  ],
  [/(\bBearer\s+)(?=[\w.~+/=-]*\d)[\w.~+/=-]{12,}/gi, "$1" + R],
  [/(\b(?:Set-)?Cookie:\s*)[^\r\n]+/gi, "$1" + R],
  // Credentials in URLs of any scheme (postgres://user:pw@, redis://:pw@).
  [/(\b[a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/:@]*:[^\s/@]+@/gi, "$1" + R + "@"],
  // Connection-string keys.
  [/(\b(?:AccountKey|SharedAccessKey|Password|Pwd)=)[^;\s"']+/gi, "$1" + R],
  // Secrets passed on command lines.
  [
    /(--(?:password|passwd|token|api-?key|client-secret|secret|access-token|auth-token)(?:=|\s+))(?!-)\S+/gi,
    "$1" + R,
  ],
  [/(\bmysql(?:dump)?\b[^\n]{0,200}?\s-p)(?!\s)\S+/g, "$1" + R],
  [/(\bsshpass\s+-p\s*)\S+/g, "$1" + R],
  [/(\b(?:curl|wget)\b[^\n]{0,200}?\s(?:-u|--user)\s+[^:\s]+:)\S+/g, "$1" + R],
  [
    /(\b(?:docker|podman|helm)\s+(?:registry\s+)?login\b[^\n]{0,200}?\s(?:-p|--password)(?:=|\s+))\S+/g,
    "$1" + R,
  ],
  [/(\bredis-cli\b[^\n]{0,200}?\s-a\s+)\S+/g, "$1" + R],
  // .netrc entries.
  [/(\bmachine\s+\S+\s+login\s+\S+\s+password\s+)\S+/g, "$1" + R],
];

// Key parts that name a secret, and pairs that do together.
const SECRET_PARTS = new Set([
  "secret",
  "password",
  "passwd",
  "passphrase",
  "pwd",
  "token",
  "apikey",
  "credential",
  "credentials",
  "privatekey",
]);
const SECRET_PAIRS =
  /(?:^|_)(?:api_key|private_key|access_key|auth_key|client_secret|secret_key|signing_key|encryption_key|master_key)(?:_|$)/;
// A trailing part that makes the key describe a secret rather than hold one.
const METADATA = new Set([
  "url",
  "uri",
  "endpoint",
  "path",
  "file",
  "dir",
  "name",
  "id",
  "type",
  "ttl",
  "expiry",
  "expires",
  "expiration",
  "length",
  "len",
  "count",
  "max",
  "min",
  "size",
  "hash",
  "hashed",
  "header",
  "field",
  "column",
  "prefix",
  "format",
  "kind",
  "mode",
  "enabled",
  "required",
  "limit",
  "timeout",
  "lifetime",
  "age",
  "policy",
  "rotation",
  "store",
  "storage",
  "env",
  "var",
  "label",
  "hint",
  "regex",
  "pattern",
  "schema",
  "version",
]);

/** Does an assignment key (DB_PASSWORD_PROD, dbPassword, accessToken, SECRET_KEY_BASE) hold a secret? */
export function secretKey(key: string) {
  const parts = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (!parts.length || METADATA.has(parts.at(-1)!)) return false;
  return (
    parts.some((p) => SECRET_PARTS.has(p)) || SECRET_PAIRS.test(parts.join("_"))
  );
}

// References to secrets, not secrets: ${VAR}, $VAR, <placeholder>, env lookups.
const PLACEHOLDER =
  /^(?:\$\{[^}]*\}|\$[A-Z_][A-Z0-9_]*|<[^>\s]*>|%[A-Z_][A-Z0-9_]*%|process\.env\b|os\.environ\b|os\.getenv\b|env\(|getenv\(|\*{3,}|\[REDACTED\])/;

const ASSIGNMENT =
  /(["']?)\b([A-Za-z_][\w.-]{0,96})\1(\s{0,8}[:=]\s{0,8})("[^"\n]{1,512}"|'[^'\n]{1,512}'|[^\s,;&'"]{1,512})/g;

export function redact(text: string) {
  let out = text.normalize("NFC");
  for (const [re, to] of RULES) out = out.replace(re, to);
  return out.replace(ASSIGNMENT, (all, quote, key, sep, value) => {
    const bare = value.replace(/^["']|["']$/g, "");
    if (!secretKey(key) || PLACEHOLDER.test(bare) || bare === R) return all;
    return quote + key + quote + sep + R;
  });
}
export const safeText = (max: number) =>
  z.string().trim().min(1).max(max).transform(redact);
export const ref = safeText(256).refine(
  (p) =>
    !p.startsWith("/") &&
    !p.includes("\\") &&
    !p.includes("\0") &&
    !p.split("/").includes("..") &&
    !/^(?:~|[A-Za-z]:)/.test(p),
);
export function terms(q: string) {
  return (q.normalize("NFC").match(/[\p{L}\p{N}_]+/gu) ?? [])
    .slice(0, 12)
    .map((t) => '"' + t + '"')
    .join(" OR ");
}
export function clip(text: string, bytes: number) {
  let result = "",
    used = 0;
  for (const c of text) {
    const n = Buffer.byteLength(c);
    if (used + n > bytes) break;
    result += c;
    used += n;
  }
  return result;
}
