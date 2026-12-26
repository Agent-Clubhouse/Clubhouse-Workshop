import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "workshop-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function writeManifest(dir, manifest) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
}

// Scripts resolve default files relative to their own location. Give tests that
// write those paths a private copy, even when multiple suites run concurrently.
export function scriptSandbox(t, ...scripts) {
  const root = tempDir(t);
  const files = ["sdk/permissions.json", "sdk/versions.json", ...scripts.map(name => `scripts/${name}.mjs`)];
  for (const file of files) {
    cpSync(resolve(import.meta.dirname, "../..", file), join(root, file));
  }
  return root;
}
