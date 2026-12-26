import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";
import { scriptSandbox } from "./sandbox.mjs";
import { validateRegistry } from "../validate-registry.mjs";

const sdk = JSON.parse(readFileSync(new URL("../../sdk/versions.json", import.meta.url), "utf8"));
const asset = "https://example.invalid/sample.zip";

function makeRelease(overrides = {}) {
  return { api: Number(sdk.latest), asset, permissions: ["storage"], ...overrides };
}

function makePlugin(overrides = {}) {
  return {
    id: "sample",
    name: "Sample",
    description: "A sample plugin",
    author: "Test Author",
    repo: "https://example.invalid/sample",
    latest: "1.0.0",
    releases: { "1.0.0": makeRelease() },
    ...overrides,
  };
}

async function validateFixture(t, contents, options) {
  const root = scriptSandbox(t, "validate-registry");
  const { validateRegistry } = await import(pathToFileURL(join(root, "scripts/validate-registry.mjs")));
  mkdirSync(join(root, "registry"));
  const registryPath = join(root, "registry/registry.json");
  if (contents !== undefined) {
    writeFileSync(registryPath, typeof contents === "string" ? contents : JSON.stringify(contents));
  }
  return validateRegistry(options);
}

describe("validateRegistry", () => {
  beforeEach((t) => {
    // Keep even the default-path test offline if asset checking is accidentally enabled.
    t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  });

  it("validates the checked-in registry without checking assets by default", async () => {
    const { errors, registry } = await validateRegistry();
    assert.deepEqual(errors, []);
    const file = new URL("../../registry/registry.json", import.meta.url);
    assert.deepEqual(registry, JSON.parse(readFileSync(file, "utf8")));
    assert.ok(Array.isArray(registry.plugins) && registry.plugins.length > 0);
    const ids = registry.plugins.map((plugin) => plugin.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(fetch.mock.callCount(), 0);
  });

  it("reports a missing registry file", async (t) => {
    assert.deepEqual(await validateFixture(t), {
      errors: ["registry/registry.json not found"],
      warnings: [],
    });
  });

  it("includes the parser diagnostic for invalid JSON", async (t) => {
    const { errors, warnings, registry } = await validateFixture(t, '{"plugins":');
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^registry\.json is not valid JSON: \S/);
    assert.deepEqual(warnings, []);
    assert.equal(registry, undefined);
  });

  it("reports both missing and mistyped top-level fields", async (t) => {
    for (const data of [{}, { version: "1", plugins: {} }]) {
      assert.deepEqual(await validateFixture(t, data), {
        errors: ["Missing or invalid top-level version field", "Missing or invalid plugins array"],
        warnings: [],
      });
    }
  });

  it("checks both supported API bounds against the SDK", async (t) => {
    const supportedApis = { latest: "99.0", minimum: "0.1" };
    const { errors } = await validateFixture(t, { version: 1, supportedApis, plugins: [] });
    assert.deepEqual(errors, [
      `supportedApis.latest (99.0) doesn't match sdk/versions.json latest (${sdk.latest})`,
      `supportedApis.minimum (0.1) doesn't match sdk/versions.json minimum (${sdk.minimum})`,
    ]);
  });

  for (const field of ["id", "name", "description", "author", "repo", "latest", "releases"]) {
    it(`reports a missing plugin ${field}`, async (t) => {
      const plugin = makePlugin();
      delete plugin[field];
      const { errors } = await validateFixture(t, { version: 1, plugins: [plugin] });
      const prefix = field === "id" ? "(unknown)" : "sample";
      assert.deepEqual(errors, [`${prefix}: Missing required field: ${field}`]);
    });
  }

  it("reports duplicate IDs across non-adjacent plugins", async (t) => {
    const plugins = [makePlugin(), makePlugin({ id: "other" }), makePlugin()];
    const { errors } = await validateFixture(t, { version: 1, plugins });
    assert.deepEqual(errors, ["Duplicate plugin ID: sample"]);
  });

  it("checks ID format, reserved prefixes and the official flag", async (t) => {
    const plugins = [
      makePlugin({ id: "Bad_ID" }),
      makePlugin({ id: "example-copy", official: false }),
      makePlugin({ id: "example-original", official: true }),
      makePlugin({ id: "other", official: "false" }),
    ];
    const { errors } = await validateFixture(t, { version: 1, plugins });
    assert.deepEqual(errors, [
      "Bad_ID: Invalid ID format (must be lowercase alphanumeric with hyphens)",
      "example-copy: The example- prefix is reserved for official examples",
      'other: "official" must be a boolean',
    ]);
  });

  it("reports when latest does not name a release", async (t) => {
    const plugins = [makePlugin({ latest: "2.0.0" })];
    const { errors } = await validateFixture(t, { version: 1, plugins });
    assert.deepEqual(errors, ['sample: latest version "2.0.0" not found in releases']);
  });

  it("checks required release fields even on older versions", async (t) => {
    const plugin = makePlugin();
    plugin.releases["0.9.0"] = { api: "0.7", permissions: "storage" };
    const { errors, warnings } = await validateFixture(t, { version: 1, plugins: [plugin] });
    assert.deepEqual(errors, [
      "sample@0.9.0: missing or invalid api version",
      "sample@0.9.0: missing asset URL",
      "sample@0.9.0: missing or invalid permissions array",
    ]);
    assert.deepEqual(warnings, []);
  });

  it("checks permissions by API and warns on sensitive permissions", async (t) => {
    // The workspace permission was added in API 0.8.
    const releases = {
      "0.9.0": makeRelease({ api: 0.7, permissions: ["workspace"] }),
      "1.0.0": makeRelease({ permissions: ["workspace", "terminal", "unknown"] }),
    };
    const plugins = [makePlugin({ releases })];
    const { errors, warnings } = await validateFixture(t, { version: 1, plugins });
    assert.deepEqual(errors, [
      'sample@0.9.0: unknown permission "workspace"',
      'sample@1.0.0: unknown permission "unknown"',
    ]);
    assert.deepEqual(warnings, ['sample@1.0.0: uses sensitive permission "terminal"']);
  });

  it("warns on an unknown API and falls back to the latest permissions", async (t) => {
    const releases = { "1.0.0": makeRelease({ api: 999, permissions: ["workspace", "unknown"] }) };
    const plugins = [makePlugin({ releases })];
    const { errors, warnings } = await validateFixture(t, { version: 1, plugins });
    assert.deepEqual(errors, ['sample@1.0.0: unknown permission "unknown"']);
    assert.deepEqual(warnings, ["sample@1.0.0: targets unknown API version 999"]);
  });

  it("reports reachable assets without warnings", async (t) => {
    fetch.mock.mockImplementationOnce(async () => ({ ok: true }));
    const log = t.mock.method(console, "log", () => {});
    const data = { version: 1, plugins: [makePlugin()] };
    const result = await validateFixture(t, data, { checkAssets: true });
    assert.deepEqual(result, { errors: [], warnings: [], registry: data });
    assert.deepEqual(log.mock.calls[0].arguments, ["  OK: sample@1.0.0 — asset reachable"]);
  });

  it("uses HEAD and warns on an unsuccessful HTTP response", async (t) => {
    const data = { version: 1, plugins: [makePlugin()] };
    const { errors, warnings } = await validateFixture(t, data, { checkAssets: true });
    assert.deepEqual(fetch.mock.calls.map((call) => call.arguments), [
      [asset, { method: "HEAD", redirect: "follow" }],
    ]);
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, [`sample@1.0.0: asset URL not reachable: ${asset}`]);
  });

  it("warns when an asset request throws", async (t) => {
    fetch.mock.mockImplementationOnce(async () => { throw new Error("offline"); });
    const data = { version: 1, plugins: [makePlugin()] };
    const { errors, warnings } = await validateFixture(t, data, { checkAssets: true });
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, [`sample@1.0.0: asset URL not reachable: ${asset}`]);
  });
});
