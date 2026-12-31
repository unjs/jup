/** Conservative, already-resolved evidence for the hidden `env --hook` mode. */
const {
  basename,
  dirname,
  isAbsolute,
  join,
  relative: pathRelative,
  sep,
} = process.getBuiltinModule("node:path");
const { lstatSync, realpathSync } = process.getBuiltinModule("node:fs");
import { ENV, envSpellings, readEnv, SYSTEM_ENV } from "../config/env-vars.ts";
import { runEnv } from "../utils/context.ts";
import { SUPPORTED_NAMES, versionFileFor } from "../config/table.ts";
import {
  defaultTtlMs,
  getHomeFolder,
  getInstallFolder,
  LAST_KNOWN_GOOD_NAME,
  readLastKnownGoodStamps,
} from "../cache/store.ts";
import { CACHE_DIRECTORY, LOCKFILE_NAME, type KnownResolution } from "../project/lockfile.ts";
import type { ProjectSearchTrace } from "../project/manifest.ts";
import { managerLockfilePath } from "../project/pm-lockfile.ts";
import { envDisabled } from "../project/env.ts";
import type { Installation, ProjectSpec, Spec } from "../types.ts";

/** Every supported setting plus currently present prefixed extension settings. */
export function hookSettings(): string[] {
  return [
    ...new Set([
      ...Object.values(ENV).flatMap((name) => envSpellings(name)),
      ...Object.keys(runEnv()).filter(
        (name) => name.startsWith("JUP_") || name.startsWith("COREPACK_"),
      ),
      SYSTEM_ENV.HOME,
      SYSTEM_ENV.XDG_CACHE_HOME,
      SYSTEM_ENV.LOCALAPPDATA,
    ]),
  ];
}

export interface EnvironmentTrace {
  readonly cwd: string;
  readonly settings: Readonly<Record<string, string | undefined>>;
  readonly deps: Set<string>;
  readonly candidates: Set<string>;
  projectDir?: string;
  selectedRoot?: string;
  cacheScope?: string;
  projectLess?: boolean;
  environmentStop?: string;
  readonly search?: ProjectSearchTrace;
  envFileSettings?: ReadonlySet<string>;
  memo?: { path: string; expires?: number };
  scopeConflict: boolean;
  validUntil: number;
  disabled: boolean;
}

export function candidateFileNames(): string[] {
  const names = new Set(["package.json", ".nvmrc", ".jup.env", ".corepack.env", ".git"]);
  for (const name of SUPPORTED_NAMES) {
    const path = versionFileFor(name)?.path;
    if (path === undefined) continue;
    // Nested candidates would need different directory-walk guards.
    if (path.includes("/") || path.includes("\\") || /[\n\0]/.test(path)) return [];
    names.add(path);
  }
  return [...names];
}

export function createEnvironmentTrace(cwd: string): EnvironmentTrace {
  const relative = (name: string) => {
    const value = readEnv(name);
    return value !== undefined && !isAbsolute(value);
  };
  return {
    cwd,
    settings: { ...runEnv() },
    deps: new Set(),
    candidates: new Set(),
    scopeConflict: false,
    search: { scope: cwd, environmentStop: cwd, directories: [], nodeModules: false },
    validUntil: Infinity,
    disabled:
      [
        ENV.HOME,
        ...envSpellings(ENV.HOME),
        SYSTEM_ENV.XDG_CACHE_HOME,
        SYSTEM_ENV.LOCALAPPDATA,
      ].some(relative) ||
      [
        ENV.SPEC_FILE,
        "COREPACK_SPEC_FILE",
        ENV.ENV_FILE,
        "COREPACK_ENV_FILE",
        "JUP_ROOT",
        "COREPACK_ROOT",
        "JUP_MIGRATE_FROM",
        "COREPACK_MIGRATE_FROM",
        "JUP_ENABLE_UNSAFE_CUSTOM_URLS",
        "COREPACK_ENABLE_UNSAFE_CUSTOM_URLS",
      ].some((name) => (runEnv()[name]?.length ?? 0) > 0),
  };
}

function containsPath(root: string, path: string): boolean {
  const relative = pathRelative(root, path);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${sep}`) && !isAbsolute(relative))
  );
}

/** The narrowest ancestral scope that encloses the selected and searched roots. */
function commonScope(root: string, other: string): string | undefined {
  for (let directory = root; ; directory = dirname(directory)) {
    if (containsPath(directory, root) && containsPath(directory, other)) return directory;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
  }
}

/** Trace the directories and stops of the actual project walk, including NoProject. */
export function traceProject(
  trace: EnvironmentTrace,
  spec: ProjectSpec,
  search?: ProjectSearchTrace,
): void {
  if (search === undefined) {
    trace.disabled = true;
    return;
  }
  const projectLess = spec.type === "NoProject";
  const target = projectLess ? search.scope : dirname(spec.target);
  trace.projectDir = target;
  trace.projectLess = projectLess;
  if (!projectLess) {
    if (trace.selectedRoot !== undefined && trace.selectedRoot !== target)
      trace.scopeConflict = true;
    trace.selectedRoot = target;
  }
  trace.environmentStop = search.environmentStop;
  trace.envFileSettings = search.projectSettings;
  // A selected project and a fallback search can have different scopes. Their
  // candidate walk spans the common ancestor; memo lookups keep the project root.
  const scope = commonScope(trace.cacheScope ?? target, search.scope);
  if (scope === undefined) trace.scopeConflict = true;
  else trace.cacheScope = scope;
  const names = candidateFileNames();
  if (names.length === 0 || search.nodeModules) {
    trace.disabled = true;
    return;
  }
  trace.deps.add(trace.cwd);
  if (!projectLess) trace.deps.add(spec.target);
  for (const directory of search.directories) {
    for (const name of names) {
      const path = join(directory, name);
      trace.candidates.add(path);
      trace.deps.add(path);
    }
  }
  if (projectLess && search.versionFile !== undefined) {
    trace.deps.add(search.versionFile);
    if (search.versionFile.startsWith(`${getInstallFolder()}/`)) {
      trace.deps.add(join(getInstallFolder(), LAST_KNOWN_GOOD_NAME));
    }
  }
  // Env files cannot supply relative host paths or forbidden configuration.
  const relative = [
    ENV.HOME,
    ...envSpellings(ENV.HOME),
    SYSTEM_ENV.XDG_CACHE_HOME,
    SYSTEM_ENV.LOCALAPPDATA,
  ].some((name) => {
    const value = readEnv(name);
    return isAbsolute(value ?? "") === false && value !== undefined;
  });
  if (relative || readEnv(ENV.SPEC_FILE) !== undefined || readEnv(ENV.ENV_FILE) !== undefined)
    trace.disabled = true;
}

export function traceDefault(trace: EnvironmentTrace, name: string, stale: boolean): void {
  if (stale) return;
  const stamp = readLastKnownGoodStamps()[name];
  if (typeof stamp === "number")
    trace.validUntil = Math.min(trace.validUntil, stamp + defaultTtlMs());
}

/** The same resolved name/range and unexpired memo that env selected, not a second resolution. */
export function traceResolution(
  trace: EnvironmentTrace,
  projectDir: string | undefined,
  descriptor: Spec,
  exact: boolean,
  installed: Installation | null,
  known: KnownResolution | null,
): void {
  if (installed === null) {
    trace.disabled = true;
    return;
  }
  if (known?.cached != null) {
    if (projectDir === undefined) trace.disabled = true;
    const { expired, expires } = known.cached;
    trace.memo = { path: join(projectDir ?? "", CACHE_DIRECTORY), expires };
    // A live project memo is this resolver's own answer. The hook's existing
    // epoch gate re-resolves after its TTL, never freezing a range forever.
    // An expired memo is not selected by env: the traced store answer remains
    // valid, and the memo file itself stays in the dependency set.
    if (expired) {
      // The ordinary env resolver already re-resolves this memo. Do not
      // introduce refreshes or freeze an expired answer on the fast path.
      // Expire at Unix second 1, not millisecond 1: the metadata is serialized
      // in whole seconds and zero would mean "no expiry", reusing stale ranges.
      trace.validUntil = Math.min(trace.validUntil, 1000);
    } else if (expires !== undefined) {
      trace.validUntil = Math.min(trace.validUntil, expires);
    } else {
      trace.disabled = true;
    }
  }
  const roots = new Set<string>();
  if (projectDir !== undefined) roots.add(projectDir);
  const root = specProjectRootFromTrace(trace);
  if (root !== undefined) roots.add(root);
  for (const dir of roots) {
    // This resolver's cache lookup is by project/tool tuple, not by the tool
    // that happened to pin this project. Changes at a sibling manager's memo
    // can therefore change a multi-runtime PATH too.
    const cacheDir = join(dir, CACHE_DIRECTORY);
    trace.deps.add(cacheDir);
    trace.deps.add(join(cacheDir, LOCKFILE_NAME));
    trace.deps.add(join(dir, LOCKFILE_NAME));
    const managerLock = managerLockfilePath(dir, descriptor.name);
    if (managerLock !== null && !envDisabled(ENV.ENABLE_PM_LOCKFILE)) trace.deps.add(managerLock);
  }
  if (projectDir !== undefined && known?.locator == null && !exact) {
    // A range answered by the store scan, rather than a lockfile or a memo.
    trace.deps.add(join(getInstallFolder(), descriptor.name));
  }
  trace.deps.add(installed.location);
  trace.deps.add(join(installed.location, ".jup"));
}

/** Host executables or external shims cannot be proven by a store fingerprint. */
export function traceEntry(trace: EnvironmentTrace, entry: string | undefined): void {
  if (entry === undefined || !entry.startsWith(`${getInstallFolder()}/`)) trace.disabled = true;
  else trace.deps.add(entry);
}

function specProjectRootFromTrace(trace: EnvironmentTrace): string | undefined {
  return trace.projectLess === true ? undefined : trace.projectDir;
}

/** Percent escape every byte: filenames are never emitted as executable code. */
export function encode(value: string): string {
  return [...Buffer.from(value)].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
}

export function quote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Reject symlink endpoints and physical traversal paths up front. The shell
 * rechecks the symlink endpoint each hit; a mutable store-entry symlink never
 * produces cache metadata. Missing entries stay explicit missing candidates.
 */
function safeDependency(path: string): "F" | "N" | undefined {
  if (!isAbsolute(path) || /[\n\0]/.test(path)) return undefined;
  try {
    if (lstatSync(path).isSymbolicLink()) return undefined;
    // This path, including the install tree, must not be reached through a
    // symlinked ancestor. Each fallback is still the existing eager behavior.
    if (realpathSync(path) !== path) return undefined;
    return "F";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "N" : undefined;
  }
}

export function hookMetadata(
  trace: EnvironmentTrace,
  path: string,
  self: readonly string[],
  command: string,
): string {
  if (
    trace.disabled ||
    trace.scopeConflict ||
    trace.projectDir === undefined ||
    self?.[1] === undefined ||
    command === "" ||
    self.some((word) => /[\n\0]/.test(word))
  )
    return "";
  const names = candidateFileNames();
  if (names.length === 0 || trace.candidates.size === 0) return "";
  // Record dependencies, not just kinds: both the store root and entry are
  // independently protected against mtime/ctime-preserving swaps. Only the
  // actual entry is a dependency; the host interpreter is not.
  trace.deps.add(join(getHomeFolder(), LAST_KNOWN_GOOD_NAME));
  if (trace.memo !== undefined) trace.deps.add(trace.memo.path);
  const root = trace.cacheScope ?? trace.projectDir;
  const boundary = root;
  trace.deps.add(self.at(-1)!);
  // A relative entry is valid for direct source invocations but cannot be
  // compared across directory changes without canonicalizing its identity.
  if (!isAbsolute(self.at(-1)!)) return "";
  const deps: string[] = [];
  const candidates = new Set<string>();
  for (const name of [...trace.deps].sort()) {
    // Project candidates are checked by the shell's current-root walk and
    // compared by path, not by an order that changes between root and child.
    if (trace.candidates.has(name)) continue;
    const kind = safeDependency(name);
    if (kind === undefined) return "";
    deps.push(`${kind}:${encode(name)}`);
  }
  for (const name of [...trace.candidates].sort()) {
    const relative = basename(name);
    if (
      !names.includes(relative) ||
      (() => {
        const target = pathRelative(root, dirname(name));
        return target === ".." || target.startsWith(`..${sep}`) || isAbsolute(target);
      })()
    )
      return "";
    // The shell walks physical ancestors from PWD to the recorded root.
    candidates.add(quote(relative));
  }
  const output = [
    "typeset -ga _JUP_ENV_CACHE_DEPS _JUP_ENV_CACHE_ROOT _JUP_ENV_CACHE_BOUNDARY _JUP_ENV_CACHE_CANDIDATES",
    `_JUP_ENV_CACHE_PATH=${quote(path)}`,
    `_JUP_ENV_CACHE_ROOT=${quote(root)}`,
    `_JUP_ENV_CACHE_BOUNDARY=${quote(boundary)}`,
    `_JUP_ENV_CACHE_JUP=${quote(command)}`,
    `_JUP_ENV_CACHE_STORE=${quote(getInstallFolder())}`,
    `_JUP_ENV_CACHE_DEPS=(${deps.map(quote).join(" ")})`,
    `_JUP_ENV_CACHE_CANDIDATES=(\n${[...candidates].join("\n")}\n)`,
    `_JUP_ENV_CACHE_VALID_UNTIL=${trace.validUntil === Infinity ? "0" : String(Math.floor(trace.validUntil / 1000))}`,
    "typeset -gA _JUP_ENV_REGISTERED_SETTINGS",
    `_JUP_ENV_REGISTERED_SETTINGS=(\n${hookSettings()
      .filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !name.startsWith("_JUP_ENV_"))
      .map(
        (name) =>
          `${quote(name)} ${quote(
            trace.envFileSettings?.has(name) &&
              envSpellings(name).every((spelling) => trace.settings[spelling] === undefined)
              ? "f:"
              : trace.settings[name] === undefined
                ? "u:"
                : `v:${trace.settings[name]}`,
          )}`,
      )
      .join("\n")}\n)`,
  ];
  return `${output.join("\n")}\n`;
}
