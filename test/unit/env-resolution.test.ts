/**
 * Rows for `resolveRuntimeEnvironments` — the §01.3-order resolution behind
 * `jup env` (§09.18).
 *
 * The resolver is the command's one agreement with the proxy path: the runtime
 * it names must be the runtime a shim would hand over. These rows pin that
 * order — `devEngines.runtime` over the version file, the lockfile tiers, the
 * exact pin, the fallback default — against the same primitives, with the store
 * seeded the way the conformance rows seed it.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveRuntimeEnvironments } from "../../src/commands/env.ts";
import { DEFINITIONS } from "../../src/config/table.ts";
import {
  CACHE_TTL_MS,
  readCachedEntry,
  readCachedResolution,
  writeCachedResolution,
} from "../../src/project/lockfile.ts";
import { createEnvironmentTrace, encode, hookMetadata } from "../../src/commands/env-fastpath.ts";
import {
  cleanupFixtures,
  createFixture,
  seedPackageManager,
} from "../conformance/_harness/index.ts";

/**
 * §04.6 — the compiled-in default a project-less directory falls back to. Read
 * from the table rather than pinned here: the table is refreshed by script, and
 * a literal would fail this row on every refresh for no behavioural reason.
 */
const NODE_DEFAULT = DEFINITIONS.node!.default;

// "0" keeps the fallback default offline and deterministic — the compiled-in
// line, never a registry lookup (§04.6), as the conformance harness does.
beforeEach(() => vi.stubEnv("COREPACK_DEFAULT_TO_LATEST", "0"));
afterEach(() => vi.unstubAllEnvs());
afterAll(cleanupFixtures);

/**
 * Point the store at a fresh fixture and return it. `HOME`/`USERPROFILE` come
 * along (§05.3): these rows run in the worker, so without this the developer's
 * own `~/.npmrc` would be an input to every resolution.
 */
function fixture(manifest?: unknown) {
  const created = createFixture(manifest);
  for (const name of ["COREPACK_HOME", "HOME", "USERPROFILE"]) vi.stubEnv(name, created.home);
  return created;
}

describe("resolveRuntimeEnvironments", () => {
  it("lets devEngines.runtime outrank the version file", async () => {
    const created = fixture({ devEngines: { runtime: { name: "node", version: "22.11.0" } } });
    created.write(".nvmrc", "24.21.0\n");

    await expect(resolveRuntimeEnvironments(created.cwd)).resolves.toEqual([
      { name: "node", reference: "22.11.0", binDir: null, installed: false },
    ]);
  });

  it("answers a declared range from the memo under node_modules", async () => {
    const created = fixture({ devEngines: { runtime: { name: "node", version: "^24.0.0" } } });
    const location = seedPackageManager(created.home, "node", "24.21.0");
    writeCachedResolution(
      created.cwd,
      { name: "node", range: "^24.0.0" },
      { name: "node", reference: "24.21.0" },
      "sha512.seeded",
      true,
    );

    await expect(resolveRuntimeEnvironments(created.cwd)).resolves.toEqual([
      { name: "node", reference: "24.21.0", binDir: join(location, "bin"), installed: true },
    ]);
  });

  it("falls back to the built-in default outside any project, once node is shimmed", async () => {
    const created = fixture();
    const shims = join(created.root, "shims");
    mkdirSync(shims);
    writeFileSync(join(shims, "node"), "#!/bin/sh\n# @jup-shim\n");
    vi.stubEnv("JUP_SHIM_DIRECTORY", shims);

    await expect(resolveRuntimeEnvironments(created.cwd)).resolves.toEqual([
      { name: "node", reference: NODE_DEFAULT, binDir: null, installed: false },
    ]);
  });

  // §10.7 — without its shim, `node` outside a pinned project is the user's own.
  it("claims nothing outside any project while nothing is shimmed", async () => {
    const created = fixture();

    await expect(resolveRuntimeEnvironments(created.cwd)).resolves.toEqual([]);
  });

  it("traces NoProject against the real discovery walk without disabling its store fallback", async () => {
    const created = fixture();
    mkdirSync(join(created.cwd, ".git"));
    const shims = join(created.root, "shims-no-project");
    mkdirSync(shims);
    writeFileSync(join(shims, "node"), "#!/bin/sh\n# @jup-shim\n");
    vi.stubEnv("JUP_SHIM_DIRECTORY", shims);
    vi.stubEnv("JUP_HOME", created.home);
    const location = seedPackageManager(created.home, "node", NODE_DEFAULT);
    const trace = createEnvironmentTrace(created.cwd);

    const runtimes = await resolveRuntimeEnvironments(created.cwd, true, trace);
    const entry = join(process.cwd(), "src/commands/env.ts");
    const metadata = hookMetadata(
      trace,
      join(location, "bin"),
      [process.execPath, entry],
      `'${process.execPath}' '${entry}'`,
    );

    expect(runtimes[0]?.binDir).toBe(join(location, "bin"));
    expect(trace.disabled).toBe(false);
    expect(trace.projectLess).toBe(true);
    const scope = trace.search!.scope;
    expect(trace.projectDir).toBe(scope);
    expect(trace.search?.directories).toContain(created.cwd);
    expect(metadata).toContain(`_JUP_ENV_CACHE_ROOT='${scope}'`);
    expect(metadata).toContain(`_JUP_ENV_CACHE_BOUNDARY='${scope}'`);
    expect(metadata).toContain("_JUP_ENV_CACHE_PATH=");
  });

  it("keeps nested exact pins local, with unique candidates and no default expiry", async () => {
    const created = fixture({ devEngines: { runtime: { name: "node", version: "24.21.0" } } });
    vi.stubEnv("JUP_HOME", created.home);
    const location = seedPackageManager(created.home, "node", "24.21.0");
    writeFileSync(
      join(created.home, "lastKnownGood.json"),
      JSON.stringify({ node: "24.20.0", "#stamps": { node: Date.now() - 172_800_000 } }),
    );
    const cwd = join(created.cwd, "a/b/c");
    mkdirSync(cwd, { recursive: true });
    const trace = createEnvironmentTrace(cwd);
    await resolveRuntimeEnvironments(cwd, false, trace);
    const entry = join(process.cwd(), "src/commands/env.ts");
    const metadata = hookMetadata(trace, join(location, "bin"), [process.execPath, entry], entry);
    expect(metadata).toContain(`_JUP_ENV_CACHE_ROOT='${created.cwd}'`);
    expect(metadata).toContain("_JUP_ENV_CACHE_VALID_UNTIL=0\n");
    const names = /_JUP_ENV_CACHE_CANDIDATES=\(\n([^)]*)\n\)/.exec(metadata)?.[1]?.split("\n");
    expect(names).toContain("'package.json'");
    expect(names).toHaveLength(new Set(names).size);
  });

  it("traces an actual node_modules/.jup memo and its same-read expiry", async () => {
    const created = fixture({ devEngines: { runtime: { name: "node", version: "^24.0.0" } } });
    vi.stubEnv("JUP_HOME", created.home);
    const older = seedPackageManager(created.home, "node", "24.20.0");
    seedPackageManager(created.home, "node", "24.21.0");
    mkdirSync(join(created.cwd, "node_modules/.jup"), { recursive: true });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    writeCachedResolution(
      created.cwd,
      { name: "node", range: "^24.0.0" },
      { name: "node", reference: "24.20.0" },
      "sha512.seeded",
      true,
    );
    clock.mockRestore();
    const memoPath = join(created.cwd, "node_modules/.jup/jup.lock");
    const memoDocument = JSON.parse(readFileSync(memoPath, "utf8")) as {
      resolutions: Record<string, { expires?: number }>;
    };
    expect(memoDocument.resolutions).toBeDefined();
    const recordedExpiry = Object.values(memoDocument.resolutions)[0]!.expires;
    expect(recordedExpiry).toBe(now + CACHE_TTL_MS);
    const trace = createEnvironmentTrace(created.cwd);

    const runtimes = await resolveRuntimeEnvironments(created.cwd, true, trace);
    const entry = join(process.cwd(), "src/commands/env.ts");
    const metadata = hookMetadata(
      trace,
      join(older, "bin"),
      [process.execPath, entry],
      `'${process.execPath}' '${entry}'`,
    );

    expect(runtimes[0]?.binDir).toBe(join(older, "bin"));
    expect(trace.memo?.path).toBe(join(created.cwd, "node_modules/.jup"));
    expect(trace.validUntil).toBe(recordedExpiry);
    expect(trace.validUntil).toBe(now + CACHE_TTL_MS);
    expect(metadata).toContain(`_JUP_ENV_CACHE_VALID_UNTIL=${Math.floor(trace.validUntil / 1000)}`);
    expect(metadata).toContain(encode(memoPath));
  });

  it("keeps project metadata when a fallback search extends beyond the selected root", async () => {
    const created = fixture();
    rmSync(join(created.cwd, "package.json"), { force: true });
    const shims = join(created.root, "shims-transition");
    mkdirSync(shims);
    writeFileSync(join(shims, "node"), "#!/bin/sh\n# @jup-shim\n");
    vi.stubEnv("JUP_SHIM_DIRECTORY", shims);
    const location = seedPackageManager(created.home, "node", NODE_DEFAULT);

    const trace = createEnvironmentTrace(created.cwd);
    const runtimes = await resolveRuntimeEnvironments(created.cwd, true, trace);
    expect(trace.projectLess).toBe(true);
    const cwd = join(created.cwd, "child");
    mkdirSync(cwd, { recursive: true });
    created.write(
      "package.json",
      JSON.stringify({ devEngines: { runtime: { name: "node", version: NODE_DEFAULT } } }),
    );

    const pinned = createEnvironmentTrace(cwd);
    const pinnedRuntimes = await resolveRuntimeEnvironments(cwd, true, pinned);
    const entry = join(process.cwd(), "src/commands/env.ts");
    const metadata = hookMetadata(
      pinned,
      join(location, "bin"),
      [process.execPath, entry],
      `'${process.execPath}' '${entry}'`,
    );

    expect(pinnedRuntimes).toEqual(runtimes);
    expect(pinned.selectedRoot).toBe(created.cwd);
    expect(pinned.deps).toContain(join(created.cwd, "package.json"));
    expect(pinned.scopeConflict).toBe(false);
    expect(metadata).not.toBe("");
  });

  it("keeps a memo lacking expiry as an expired fallback, and reuses one injected read", () => {
    const created = fixture({ devEngines: { runtime: { name: "node", version: "^24.0.0" } } });
    const descriptor = { name: "node", range: "^24.0.0" };
    const locator = { name: "node", reference: "24.20.0" };
    const memoPath = join(created.cwd, "node_modules/.jup/jup.lock");
    mkdirSync(join(created.cwd, "node_modules/.jup"), { recursive: true });
    writeCachedResolution(created.cwd, descriptor, locator, "sha512.seeded", true);
    const document = JSON.parse(readFileSync(memoPath, "utf8"));
    const key = Object.keys(document.resolutions)[0]!;
    delete document.resolutions[key].expires;
    writeFileSync(memoPath, `${JSON.stringify(document)}\n`);
    const now = Date.now();
    const read = readCachedEntry(created.cwd, descriptor, now);
    // Change the backing file after the injected read. Its parsed answer cannot
    // depend on another file read, or on expiry computed from a second clock.
    rmSync(memoPath);
    const cached = readCachedResolution(created.cwd, descriptor, now, read);

    expect(read?.expired).toBe(true);
    expect(cached).toEqual({ locator, expired: true, expires: undefined });
  });
});
