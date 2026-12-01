// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  resolveWorkersExtension,
  resolveWorkersExtensionFromHomes,
  workersBundlePath,
  workersExtensionPath,
  workersHomeCandidates,
} from "./omo-session.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "omo-workers-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

interface HomeFixture {
  home: string;
  checkout: string;
}

async function makeHome(
  name: string,
  files: { pluginId?: string; ts?: boolean; bundle?: boolean } = {},
): Promise<HomeFixture> {
  const homeDir = join(root, name);
  const checkout = join(root, `${name}-checkout`);
  await mkdir(join(checkout, "extension"), { recursive: true });
  await writeFile(join(checkout, "paseo-plugin.json"), `${JSON.stringify({ id: files.pluginId ?? "omo" })}\n`, "utf8");
  if (files.ts !== false) {
    await writeFile(join(checkout, "extension", "omo-tools.ts"), "export default () => {};\n", "utf8");
  }
  if (files.bundle === true) {
    await mkdir(join(checkout, ".qa", "thin-provider"), { recursive: true });
    await writeFile(join(checkout, ".qa", "thin-provider", "omo-tools.mjs"), "export default () => {};\n", "utf8");
  }
  await mkdir(homeDir, { recursive: true });
  await writeFile(join(homeDir, "config.json"), `${JSON.stringify({ plugins: { omo: { path: checkout } } })}\n`, "utf8");
  return { home: homeDir, checkout };
}

describe("workersHomeCandidates", () => {
  it("puts PASEO_HOME first and de-duplicates the rest", () => {
    const home = "/home/person";

    expect(workersHomeCandidates({}, home)).toEqual([join(home, ".paseo"), join(home, ".paseo-dev")]);
    expect(workersHomeCandidates({ PASEO_HOME: join(home, ".paseo") }, home)).toEqual([
      join(home, ".paseo"),
      join(home, ".paseo-dev"),
    ]);
    expect(workersHomeCandidates({ PASEO_HOME: "/opt/paseo" }, home)).toEqual([
      "/opt/paseo",
      join(home, ".paseo"),
      join(home, ".paseo-dev"),
    ]);
  });

  it("tries the dev home before production only while the variant flag is on", () => {
    const home = "/home/person";

    expect(workersHomeCandidates({ PASEO_OMO_MCP_PROVIDER: "on" }, home)).toEqual([
      join(home, ".paseo-dev"),
      join(home, ".paseo"),
    ]);
    expect(workersHomeCandidates({ PASEO_OMO_MCP_PROVIDER: "off" }, home)).toEqual([
      join(home, ".paseo"),
      join(home, ".paseo-dev"),
    ]);
  });
});

describe("resolveWorkersExtensionFromHomes", () => {
  it("returns an installed checkout's TypeScript source", async () => {
    const first = await makeHome("first");

    expect(resolveWorkersExtensionFromHomes([first.home])).toBe(join(first.checkout, "extension", "omo-tools.ts"));
  });

  it("skips a home with no config or no matching plugin", async () => {
    const missing = join(root, "no-config");
    await mkdir(missing);
    const other = await makeHome("other", { pluginId: "someone-else" });
    const good = await makeHome("good");

    expect(resolveWorkersExtensionFromHomes([missing, other.home])).toBeUndefined();
    expect(resolveWorkersExtensionFromHomes([missing, other.home, good.home])).toBe(
      join(good.checkout, "extension", "omo-tools.ts"),
    );
  });

  it("honours plugins.omo.installation.identity.path", async () => {
    const pluginHome = join(root, "identity-home");
    const checkout = join(root, "identity-checkout");
    await mkdir(join(checkout, "extension"), { recursive: true });
    await writeFile(join(checkout, "paseo-plugin.json"), '{"id":"omo"}\n', "utf8");
    await writeFile(join(checkout, "extension", "omo-tools.ts"), "export default () => {};\n", "utf8");
    await mkdir(pluginHome, { recursive: true });
    await writeFile(
      join(pluginHome, "config.json"),
      JSON.stringify({ plugins: { omo: { installation: { identity: { path: checkout } } } } }),
      "utf8",
    );

    expect(resolveWorkersExtensionFromHomes([pluginHome])).toBe(join(checkout, "extension", "omo-tools.ts"));
  });

  it("falls back to the prebuilt bundle when the source is gone", async () => {
    const bundleOnly = await makeHome("bundle-only", { ts: false, bundle: true });

    expect(resolveWorkersExtensionFromHomes([bundleOnly.home])).toBe(
      join(bundleOnly.checkout, ".qa", "thin-provider", "omo-tools.mjs"),
    );
  });

  it("returns undefined when neither file exists", async () => {
    const empty = await makeHome("empty", { ts: false });

    expect(resolveWorkersExtensionFromHomes([empty.home])).toBeUndefined();
  });
});

describe("resolveWorkersExtension", () => {
  it("resolves the dev home first when the bundle has no module URL", async () => {
    const dev = await makeHome(".paseo-dev");
    const prod = await makeHome(".paseo");

    const resolved = resolveWorkersExtension({ metaUrl: null, env: { PASEO_OMO_MCP_PROVIDER: "on" }, home: root });

    expect(resolved).toEqual({
      tsPath: join(dev.checkout, "extension", "omo-tools.ts"),
      bundlePath: join(dev.checkout, ".qa", "thin-provider", "omo-tools.mjs"),
    });
    expect(prod.checkout).not.toBe(dev.checkout);
  });

  it("prefers ~/.paseo when the variant flag is off", async () => {
    const dev = await makeHome(".paseo-dev");
    const prod = await makeHome(".paseo");

    const resolved = resolveWorkersExtension({ metaUrl: null, env: {}, home: root });

    expect(resolved.tsPath).toBe(join(prod.checkout, "extension", "omo-tools.ts"));
    expect(resolved.tsPath).not.toBe(join(dev.checkout, "extension", "omo-tools.ts"));
  });

  it("resolves nothing when no installed home has this plugin", () => {
    expect(resolveWorkersExtension({ metaUrl: null, env: {}, home: join(root, "nowhere") })).toEqual({});
  });

  it("still uses the module URL when the bundle kept it", () => {
    expect(resolveWorkersExtension({ metaUrl: "file:///p/server/provider/omo-session.js" })).toEqual({
      tsPath: "/p/extension/omo-tools.ts",
      bundlePath: "/p/.qa/thin-provider/omo-tools.mjs",
    });
  });

  it("reads the module URL of this package in ESM", () => {
    expect(workersExtensionPath()).toMatch(/extension[/\\]omo-tools\.ts$/);
    expect(workersBundlePath()).toMatch(/\.qa[/\\]thin-provider[/\\]omo-tools\.mjs$/);
  });
});
