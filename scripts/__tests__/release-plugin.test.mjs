import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { execFileSync, spawnSync } from "child_process";
import { createHash } from "crypto";
import { scriptSandbox } from "./sandbox.mjs";

const fixtures = resolve(import.meta.dirname, "fixtures");

// The CLI writes its zip next to scripts/. Keep both the plugin and its output
// private so a test can never overwrite a release archive in the checkout.
function setup(t, id, fixture) {
  const root = realpathSync(scriptSandbox(t, "release-plugin", "validate-manifest"));
  const pluginDir = join(root, id);
  if (fixture) cpSync(join(fixtures, fixture), pluginDir, { recursive: true });
  else mkdirSync(pluginDir);

  function run(version) {
    const result = spawnSync(process.execPath, ["scripts/release-plugin.mjs", pluginDir, version], {
      cwd: root, encoding: "utf8", timeout: 30000,
    });
    assert.ifError(result.error);
    return result;
  }

  function expectFailure(version, diagnostic) {
    const { status, stdout, stderr } = run(version);
    assert.equal(status, 1, stderr);
    assert.equal(stdout, "");
    assert.match(stderr, diagnostic);
  }

  function expectRelease(version) {
    const { status, stdout, stderr } = run(version);
    assert.equal(status, 0, stderr);
    const result = JSON.parse(stdout);
    const tag = `${id}-v${version}`;
    assert.equal(result.pluginId, id);
    assert.equal(result.version, version);
    assert.equal(result.tag, tag);
    assert.equal(result.zipPath, join(root, tag + ".zip"));
    assert.deepEqual(result.manifest, JSON.parse(readFileSync(join(pluginDir, "manifest.json"), "utf8")));
    const data = readFileSync(result.zipPath);
    assert.ok(data.length > 0);
    assert.equal(result.size, data.length);
    assert.equal(result.sha256, createHash("sha256").update(data).digest("hex"));
    const listing = execFileSync("unzip", ["-Z1", result.zipPath], { encoding: "utf8" });
    const entries = listing.trim().split(/\r?\n/);
    assert.ok(entries.includes("manifest.json"));
    return entries;
  }

  return { pluginDir, expectRelease, expectFailure };
}

describe("release-plugin.mjs", () => {
  it("packages a pack with its README and excludes even an existing dist directory", (t) => {
    const { pluginDir, expectRelease } = setup(t, "test-pack", "pack-plugin");
    writeFileSync(join(pluginDir, "README.md"), "Test pack");
    mkdirSync(join(pluginDir, "dist"));
    writeFileSync(join(pluginDir, "dist/main.js"), "not a pack asset");
    assert.deepEqual(expectRelease("0.1.0").sort(), ["README.md", "manifest.json"]);
  });

  it("packages a full plugin (with build) including the built entry point", (t) => {
    const { pluginDir, expectRelease } = setup(t, "test-full", "full-plugin");
    const entries = expectRelease("1.0.0");
    assert.ok(entries.includes("dist/main.js"));
    assert.deepEqual(readFileSync(join(pluginDir, "dist/main.js")), readFileSync(join(pluginDir, "src/main.tsx")));
  });

  it("rejects a version mismatch", (t) => {
    const { expectFailure } = setup(t, "test-pack", "pack-plugin");
    expectFailure("9.9.9", /^ERROR: Version mismatch: manifest has 0\.1\.0, expected 9\.9\.9\n$/);
  });

  it("reports a missing manifest", (t) => {
    const { expectFailure } = setup(t, "empty-plugin");
    expectFailure("1.0.0", /^ERROR: manifest\.json not found in /);
  });

  it("rejects unknown permissions even when the entry point exists", (t) => {
    const { pluginDir, expectFailure } = setup(t, "bad-plugin", "bad-manifest");
    mkdirSync(join(pluginDir, "dist"));
    writeFileSync(join(pluginDir, "dist/main.js"), "");
    expectFailure("1.0.0", /^ERROR: Unknown permission: "nonexistent-permission"/);
  });

  it("rejects a missing entry point, then accepts the repaired prebuilt plugin", (t) => {
    const { pluginDir, expectFailure, expectRelease } = setup(t, "test-full");
    cpSync(join(fixtures, "full-plugin/manifest.json"), join(pluginDir, "manifest.json"));
    expectFailure("1.0.0", /^ERROR: main entry point not found: \.\/dist\/main\.js\n$/);
    mkdirSync(join(pluginDir, "dist"));
    writeFileSync(join(pluginDir, "dist/main.js"), "export {};");
    assert.ok(expectRelease("1.0.0").includes("dist/main.js"));
  });
});
