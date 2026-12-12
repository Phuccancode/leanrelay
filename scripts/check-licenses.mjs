// Check the installed distribution against the lock before packing it.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const allowed = new Set([
  "MIT",
  "Apache-2.0",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
]);
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const rows = [];
for (const [dir, pkg] of Object.entries(lock.packages)) {
  if (!dir || pkg.dev) continue;
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.equal(manifest.version, pkg.version, dir);
  assert.equal(manifest.license, pkg.license, dir);
  assert.ok(allowed.has(pkg.license), dir);
  assert.match(pkg.integrity, /^sha512-/);
  const files = readdirSync(dir)
    .filter(
      (f) =>
        /^(licen[sc]e|copying|notice)/i.test(f) &&
        statSync(join(dir, f)).isFile(),
    )
    .sort();
  assert.ok(files.length, dir);
  for (const f of files) {
    const bytes = readFileSync(join(dir, f));
    assert.ok(bytes.length > 0);
    rows.push({
      package: manifest.name,
      version: pkg.version,
      license: pkg.license,
      file: dir + "/" + f,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
}
console.log(JSON.stringify(rows, null, 2));
