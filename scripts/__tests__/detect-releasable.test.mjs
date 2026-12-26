import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "child_process";
import { mkdirSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { detectReleasable } from "../detect-releasable.mjs";
import { tempDir, writeManifest } from "./sandbox.mjs";

function fixture(t, latest) {
  const root = tempDir(t);
  const pluginsDir = join(root, "plugins");
  const registryPath = join(root, "registry.json");
  if (latest) {
    const plugins = Object.entries(latest).map(([id, latest]) => ({ id, latest }));
    writeFileSync(registryPath, JSON.stringify({ plugins }));
  }
  return { pluginsDir, registryPath };
}

describe("detectReleasable", () => {
  for (const [latest, version, expected] of [
    ["1.0.0", "1.0.0", false],
    ["1.9.9", "2.0.0", true],
    ["2.0.0", "1.9.9", false],
    ["1.9.9", "1.10.0", true],
    ["1.10.0", "1.9.9", false],
    ["1.0.9", "1.0.10", true],
    ["1.0.10", "1.0.9", false],
    ["1.0.0-beta.1", "1.0.0", true],
    ["1.0.0", "1.0.0-beta.1", false],
    ["1.0.0-beta.1", "1.0.0-beta.1", false],
    ["1.0.0-beta.1", "1.0.0-beta.2", true],
    ["1.0.0-beta.2", "1.0.0-beta.1", false],
    ["1.0.0-pre-1", "1.0.0-pre-2", true],
    ["1.0.0", "1.0.1-beta.1", true],
  ]) {
    it(`${expected ? "includes" : "excludes"} ${version} against ${latest}`, (t) => {
      const paths = fixture(t, { plugin: latest });
      writeManifest(join(paths.pluginsDir, "plugin"), { id: "plugin", version });
      const release = { pluginId: "plugin", version, tag: `plugin-v${version}`, currentLatest: latest };
      assert.deepEqual(detectReleasable(paths), expected ? [release] : []);
    });
  }

  it("selects only new and bumped plugins, even among unusable entries", (t) => {
    const paths = fixture(t, { stable: "1.0.0", bumped: "1.0.0" });
    const dir = (name) => join(paths.pluginsDir, name);
    writeManifest(dir("stable"), { id: "stable", version: "1.0.0" });
    writeManifest(dir("bumped"), { id: "bumped", version: "1.1.0" });
    writeManifest(dir("new"), { id: "new", version: "0.1.0", kind: "pack" });
    writeManifest(dir("no-id"), { version: "1.0.0" });
    writeManifest(dir("no-version"), { id: "no-version" });
    mkdirSync(dir("empty"));
    mkdirSync(dir("invalid"));
    writeFileSync(join(dir("invalid"), "manifest.json"), "{");
    writeFileSync(dir("README.md"), "A file, not a plugin directory.");

    const releases = detectReleasable(paths).sort((a, b) => a.pluginId.localeCompare(b.pluginId));
    assert.deepEqual(releases, [
      { pluginId: "bumped", version: "1.1.0", tag: "bumped-v1.1.0", currentLatest: "1.0.0" },
      { pluginId: "new", version: "0.1.0", tag: "new-v0.1.0", currentLatest: null },
    ]);
  });

  it("handles a missing plugin directory and a missing registry independently", (t) => {
    const paths = fixture(t);
    assert.deepEqual(detectReleasable(paths), []);
    writeManifest(join(paths.pluginsDir, "folder"), { id: "first", version: "1.0.0" });
    assert.deepEqual(detectReleasable(paths), [
      { pluginId: "first", version: "1.0.0", tag: "first-v1.0.0", currentLatest: null },
    ]);
  });

  it("honors both CLI paths and writes exactly one JSON array", (t) => {
    const { pluginsDir, registryPath } = fixture(t, { cli: "1.0.0", stable: "2.0.0" });
    writeManifest(join(pluginsDir, "cli"), { id: "cli", version: "1.0.1" });
    writeManifest(join(pluginsDir, "stable"), { id: "stable", version: "2.0.0" });
    const script = resolve(import.meta.dirname, "../detect-releasable.mjs");
    const output = execFileSync(process.execPath, [
      script, "--plugins-dir", pluginsDir, "--registry", registryPath,
    ], { encoding: "utf8" });
    const expected = [{ pluginId: "cli", version: "1.0.1", tag: "cli-v1.0.1", currentLatest: "1.0.0" }];
    assert.equal(output, JSON.stringify(expected, null, 2) + "\n");
  });
});
