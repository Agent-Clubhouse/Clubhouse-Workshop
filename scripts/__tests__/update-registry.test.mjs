import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { pathToFileURL } from "url";
import { updateRegistry } from "../update-registry.mjs";
import { scriptSandbox, tempDir } from "./sandbox.mjs";

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const registryFixture = resolve(import.meta.dirname, "fixtures/mock-registry.json");

function release(pluginId = "test-plugin", version = "1.0.0", overrides = {}) {
  return {
    pluginId,
    version,
    tag: `${pluginId}-v${version}`,
    sha256: "abc123def456",
    size: 5000,
    manifest: {
      id: pluginId,
      version,
      name: "Test Plugin",
      description: "A test plugin",
      author: "Test Author",
      engine: { api: 0.7 },
      scope: "project",
      main: "./dist/main.js",
      permissions: ["storage", "notifications"],
      ...overrides,
    },
  };
}

function fixture(t) {
  const registryPath = join(tempDir(t), "registry.json");
  writeFileSync(registryPath, readFileSync(registryFixture));
  return { registryPath, validate: false };
}

async function isolatedUpdater(t) {
  const root = scriptSandbox(t, "update-registry", "validate-registry");
  const { updateRegistry } = await import(pathToFileURL(join(root, "scripts/update-registry.mjs")));
  const dir = join(root, "registry");
  mkdirSync(dir);
  return { updateRegistry, dir };
}

describe("updateRegistry", () => {
  it("creates a registry and persists the exact release metadata", async (t) => {
    const registryPath = join(tempDir(t), "new.json");
    const { registry } = await updateRegistry([release()], { registryPath, validate: false });
    assert.equal(registry.version, 1);
    assert.deepEqual(registry.plugins, [{
      id: "test-plugin",
      name: "Test Plugin",
      description: "A test plugin",
      author: "Test Author",
      official: true,
      repo: "https://github.com/Agent-Clubhouse/Clubhouse-Workshop",
      path: "plugins/test-plugin",
      tags: [],
      latest: "1.0.0",
      releases: {
        "1.0.0": {
          api: 0.7,
          asset: "https://github.com/Agent-Clubhouse/Clubhouse-Workshop/releases/download/test-plugin-v1.0.0/test-plugin-v1.0.0.zip",
          sha256: "abc123def456",
          size: 5000,
          permissions: ["storage", "notifications"],
        },
      },
    }]);
    assert.equal(readFileSync(registryPath, "utf8"), JSON.stringify(registry, null, 2) + "\n");
  });

  it("refreshes existing metadata while retaining previous releases and other plugins", async (t) => {
    const options = fixture(t);
    const [original, other] = readJson(options.registryPath).plugins;
    const change = release(original.id, "1.1.0", { author: "New Author" });
    const { registry } = await updateRegistry([change], options);
    const [updated, untouched] = registry.plugins;
    assert.equal(registry.plugins.length, 2);
    assert.deepEqual(untouched, other);
    assert.equal(updated.name, "Test Plugin");
    assert.equal(updated.description, "A test plugin");
    assert.equal(updated.author, "New Author");
    assert.equal(updated.latest, "1.1.0");
    assert.equal(updated.repo, original.repo);
    assert.deepEqual(updated.tags, original.tags);
    assert.deepEqual(updated.releases["1.0.0"], original.releases["1.0.0"]);
    assert.equal(updated.releases["1.1.0"].sha256, "abc123def456");
  });

  it("groups repeated IDs within a batch and preserves insertion order on retry", async (t) => {
    const options = { ...fixture(t), repo: "https://example.invalid/workshop" };
    const batch = [
      release("plugin-b", "2.0.0"),
      release("plugin-a", "1.0.0"),
      release("plugin-c", "0.1.0", { kind: "pack", permissions: undefined }),
      release("plugin-b", "2.1.0"),
    ];
    const { registry } = await updateRegistry(batch, options);
    assert.deepEqual(registry.plugins.map(p => [p.id, p.latest]), [
      ["existing-plugin", "1.0.0"], ["another-plugin", "2.0.0"],
      ["plugin-b", "2.1.0"], ["plugin-a", "1.0.0"], ["plugin-c", "0.1.0"],
    ]);
    const b = registry.plugins[2];
    const c = registry.plugins[4];
    assert.deepEqual(Object.keys(b.releases), ["2.0.0", "2.1.0"]);
    assert.equal(b.releases["2.1.0"].asset, "https://example.invalid/workshop/releases/download/plugin-b-v2.1.0/plugin-b-v2.1.0.zip");
    assert.deepEqual(c.releases["0.1.0"].permissions, []);
    await updateRegistry(batch, options);
    assert.deepEqual(readJson(options.registryPath).plugins, registry.plugins);
  });

  it("updates only the first matching record if the input contains duplicate IDs", async (t) => {
    const options = fixture(t);
    const registry = readJson(options.registryPath);
    const duplicate = { ...registry.plugins[0], name: "Duplicate" };
    registry.plugins.push(duplicate);
    writeFileSync(options.registryPath, JSON.stringify(registry));
    const result = await updateRegistry([release(duplicate.id, "1.1.0")], options);
    assert.equal(result.registry.plugins[0].latest, "1.1.0");
    assert.deepEqual(result.registry.plugins[2], duplicate);
  });

  it("syncs active and deprecated API versions, omitting removed ones", async (t) => {
    const options = fixture(t);
    const versionsPath = join(tempDir(t), "versions.json");
    const versions = {
      "0.1": { status: "removed" },
      "0.2": { status: "deprecated" },
      "0.3": { status: "active" },
    };
    writeFileSync(versionsPath, JSON.stringify({ latest: "0.3", minimum: "0.2", versions }));
    const { registry } = await updateRegistry([], { ...options, versionsPath });
    assert.deepEqual(registry.supportedApis, { latest: "0.3", minimum: "0.2", versions: ["0.2", "0.3"] });
  });

  it("validates the file it wrote and can repair an invalid release", async (t) => {
    const { updateRegistry, dir } = await isolatedUpdater(t);
    const invalid = release("test-plugin", "1.0.0", { permissions: ["invalid-permission"] });
    const rejected = await updateRegistry([invalid]);
    assert.deepEqual(rejected.errors, ['test-plugin@1.0.0: unknown permission "invalid-permission"']);

    const result = await updateRegistry([release()]);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(readJson(join(dir, "registry.json")), result.registry);
    assert.equal(result.registry.plugins.length, 1);
    assert.deepEqual(result.registry.plugins[0].releases["1.0.0"].permissions, ["storage", "notifications"]);
  });

  it("keeps preview releases separate from stable and respects explicit paths", async (t) => {
    const { updateRegistry, dir } = await isolatedUpdater(t);
    const stable = join(dir, "registry.json");
    const previous = readFileSync(registryFixture, "utf8");
    writeFileSync(stable, previous);
    const result = await updateRegistry([release()], { channel: "preview" });
    const preview = join(dir, "preview-registry.json");
    const first = readFileSync(preview, "utf8");
    assert.deepEqual(result.errors, []);
    assert.equal(JSON.parse(first).plugins[0].id, "test-plugin");
    assert.equal(readFileSync(stable, "utf8"), previous);

    const registryPath = join(dir, "custom.json");
    await updateRegistry([release("custom")], { registryPath, channel: "preview", validate: false });
    assert.equal(readJson(registryPath).plugins[0].id, "custom");
    assert.equal(readFileSync(preview, "utf8"), first);
    assert.equal(readFileSync(stable, "utf8"), previous);
  });
});
