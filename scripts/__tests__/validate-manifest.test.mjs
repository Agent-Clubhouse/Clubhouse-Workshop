import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import { readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { pathToFileURL } from "url";
import { validateManifest } from "../validate-manifest.mjs";
import { scriptSandbox, tempDir, writeManifest } from "./sandbox.mjs";

const fixture = resolve(import.meta.dirname, "fixtures/full-plugin");
const valid = JSON.parse(readFileSync(join(fixture, "manifest.json"), "utf8"));

function check(t, overrides) {
  const dir = tempDir(t);
  writeManifest(dir, { ...valid, ...overrides });
  return validateManifest(dir);
}

describe("validateManifest", () => {
  it("returns the intact full-plugin fixture without diagnostics", () => {
    assert.deepEqual(validateManifest(fixture), { errors: [], warnings: [], manifest: valid });
  });

  for (const field of ["id", "name", "version", "description", "author", "engine", "scope", "main"]) {
    it(`requires ${field} for regular plugins`, (t) => {
      const { errors } = check(t, { [field]: undefined });
      assert.deepEqual(errors, [`Missing required field: ${field}`]);
    });
  }

  it("exempts only the main entry point for a pack", (t) => {
    const pack = { kind: "pack", main: undefined };
    assert.deepEqual(check(t, pack).errors, []);
    assert.deepEqual(check(t, { ...pack, author: undefined }).errors, ["Missing required field: author"]);
  });

  for (const [input, expected] of [
    [{ kind: "unknown" }, /^Invalid kind: "unknown"/],
    [{ id: "MyPlugin" }, /^Invalid ID format: "MyPlugin"/],
    [{ version: "v1" }, /^Invalid version: "v1"/],
    [{ scope: "global" }, /^Invalid scope: "global"/],
    [{ engine: { api: 999 } }, /^Unknown API version: 999 /],
    [{ permissions: ["bogus"] }, /^Unknown permission: "bogus"/],
    [{ permissions: "storage" }, /^permissions must be an array$/],
    [{ allowedCommands: "git" }, /^allowedCommands must be an array$/],
    [{ allowedCommands: ["git", 3] }, /^allowedCommands entries must be strings, got: number$/],
  ]) {
    it(`rejects ${JSON.stringify(input)}`, (t) => {
      const { errors } = check(t, input);
      assert.equal(errors.length, 1);
      assert.match(errors[0], expected);
    });
  }

  it("accepts a prerelease, dual scope, and a list of commands", (t) => {
    const { errors, warnings } = check(t, {
      kind: "plugin", version: "1.2.3-beta.1", scope: "dual", allowedCommands: ["git"],
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, []);
  });

  it("distinguishes removed APIs from deprecated APIs using isolated metadata", async (t) => {
    const root = scriptSandbox(t, "validate-manifest");
    const { validateManifest: validate } = await import(pathToFileURL(join(root, "scripts/validate-manifest.mjs")));
    const versions = { "0.3": { status: "removed" }, "0.4": { status: "deprecated", removalTarget: "2030-01-01" } };
    writeFileSync(join(root, "sdk/versions.json"), JSON.stringify({ latest: "0.7", versions }));
    const dir = join(root, "plugin");
    writeManifest(dir, { ...valid, engine: { api: 0.3 } });
    const removed = validate(dir);
    assert.deepEqual(removed.errors, ["Plugin targets removed API version 0.3"]);
    assert.deepEqual(removed.warnings, []);
    writeManifest(dir, { ...valid, engine: { api: 0.4 } });
    const deprecated = validate(dir);
    assert.deepEqual(deprecated.errors, []);
    assert.deepEqual(deprecated.warnings, [
      "Plugin targets deprecated API version 0.4 (removal target: 2030-01-01). Consider migrating to v0.7.",
    ]);
  });

  it("checks permissions against the requested API and still reports sensitive ones", (t) => {
    const { errors, warnings } = check(t, { engine: { api: 0.6 }, permissions: ["files.watch"] });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^Unknown permission: "files\.watch" \(valid for API 0\.6:/);
    assert.deepEqual(warnings, ['Sensitive permission: "files.watch" — requires justification in review']);
  });

  it("warns about a legacy official flag, even when false", (t) => {
    const { errors, warnings } = check(t, { official: false });
    assert.deepEqual(errors, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^"official" field is deprecated/);
  });

  it("warns only when a declarative settings panel lacks settings", (t) => {
    const settingsPanel = "declarative";
    const message = 'settingsPanel is "declarative" but contributes.settings is empty or missing';
    assert.deepEqual(check(t, { settingsPanel }).warnings, [message]);
    assert.deepEqual(check(t, { settingsPanel, contributes: { settings: [] } }).warnings, [message]);
    assert.deepEqual(check(t, { settingsPanel, contributes: { settings: [{ key: "enabled" }] } }).warnings, []);
  });

  it("distinguishes a missing manifest from malformed JSON", (t) => {
    const dir = tempDir(t);
    assert.deepEqual(validateManifest(dir).errors, [`manifest.json not found in ${dir}`]);
    writeFileSync(join(dir, "manifest.json"), "{");
    assert.match(validateManifest(dir).errors[0], /^manifest.json is not valid JSON:/);
  });

  it("checks the declared entry point only in strict mode and succeeds after a build", (t) => {
    const dir = tempDir(t);
    writeManifest(dir, { ...valid, main: "./custom.js" });
    assert.deepEqual(validateManifest(dir).errors, []);
    assert.deepEqual(validateManifest(dir, { strict: true }).errors, ["main entry point not found: ./custom.js"]);
    writeFileSync(join(dir, "custom.js"), "");
    assert.deepEqual(validateManifest(dir, { strict: true }).errors, []);
  });

  it("keeps successful CLI output on stdout and strict failures on stderr", (t) => {
    const dir = tempDir(t);
    writeManifest(dir, { ...valid, permissions: ["process"] });
    const script = resolve(import.meta.dirname, "../validate-manifest.mjs");
    const run = (...args) => spawnSync(process.execPath, [script, dir, ...args], { encoding: "utf8" });
    const warning = 'WARNING: Sensitive permission: "process" — requires justification in review\n';
    const normal = run();
    assert.equal(normal.status, 0);
    assert.equal(normal.stdout, "OK: test-full v1.0.0 (API 0.7, scope: project)\n");
    assert.equal(normal.stderr, warning);
    const strict = run("--strict");
    assert.equal(strict.status, 1);
    assert.equal(strict.stdout, "");
    assert.equal(strict.stderr, warning + "ERROR: main entry point not found: ./dist/main.js\n");
  });
});
