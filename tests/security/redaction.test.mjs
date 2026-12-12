import { test } from "node:test";
import assert from "node:assert/strict";
import { redact } from "../../dist/privacy.js";

// Synthetic values shaped like real credentials; none is a live secret.
const secrets = [
  "password=hunter2pass",
  'DB_PASSWORD: "s3cr3t!"',
  "Authorization: Bearer abcdefghij123456",
  "Authorization: token ghx1234567890",
  "postgres://app:pw123456@db:5432/x",
  "redis://:pw123456@cache:6379",
  "mysql -uroot -pS3cretPass db",
  "curl -u admin:adminpw https://example.invalid",
  "docker login -u me -p dckrSecret1 registry.example.invalid",
  "--api-key abcdef123456",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
  "AIza" + "SyA1234567890abcdefghijklmnopqrstuv",
  "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789",
  "sk-ant-" + "api03-abcdefghijklmnop",
  "https://hooks.slack.com/services/T000/B000/XXXX",
  "AccountKey=abc123def456==;",
  "machine api.example.invalid login me password pw12345",
  "Cookie: session=abcd1234",
  "xoxb-" + "1234567890-abcdefghij",
  "sk_live_" + "abcdefghijklmnop1234",
  '"client_secret": "abcd1234efgh"',
  "SECRET_KEY=django-insecure-abc123",
  "SECRET_KEY_BASE=abcdef123456",
  "DB_PASSWORD_PROD=hunter2pass",
  'dbPassword: "Hunter2Hunter2"',
  "accessToken=abc.def.ghi123",
  "refreshToken: r3fr3sh",
  'secretKey = "xyz12345"',
  "DB_PASSWORD=$uperSecret99",
  "bearer abcdef1234567890",
  "https://api.example.invalid/v1?password=pw123456&x=1",
  "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----",
];
const ordinary = [
  "tokenizer = unicode61 remove_diacritics 2",
  "max_tokens: 1000",
  "TOKEN_URL=https://example.com/token",
  "password: process.env.DB_PASSWORD",
  "api_key = ${API_KEY}",
  "scikit-learn task-12345678",
  "use the refresh token rotation",
  "a bearer token is sent",
  "https://example.com/path@v2",
  "git@github.com:org/repo.git",
  "password_hash column stores bcrypt",
  "Quyết định: dùng Redis cho phiên đăng nhập",
  "DB_PASSWORD=$DB_PASSWORD",
  "refresh_token_ttl = 7d",
  "token_count: 4",
  "Bearer authentication scheme",
];

test("known credential shapes are redacted", () => {
  for (const s of secrets)
    assert.match(redact(s), /\[REDACTED\]/, "missed: " + s.slice(0, 24));
});

test("ordinary technical text is not altered", () => {
  for (const s of ordinary) assert.equal(redact(s), s.normalize("NFC"));
});

test("redaction is idempotent and bounded on large input", () => {
  for (const s of secrets) assert.equal(redact(redact(s)), redact(s));
  const big = "x=".repeat(200000) + "password=" + "a".repeat(100000);
  const started = performance.now();
  redact(big);
  assert.ok(performance.now() - started < 2000);
});
