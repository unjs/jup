import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanEnv, run } from "./_harness/run.ts";
import { writeCachedResolution } from "../../src/project/lockfile.ts";

const BIN = fileURLToPath(new URL("../../src/bin.ts", import.meta.url));
const POSIX = process.platform !== "win32";
const SHELLS = ["zsh", "bash"] as const;
type Dialect = (typeof SHELLS)[number];
// The global test setup deliberately removes JUP_*/COREPACK_* variables before
// importing this file. Keep this harness-only selector outside their namespace.
const BASH = process.env.TEST_BASH ?? "/bin/bash";
const BASH_FAST_PATH =
  spawnSync(
    BASH,
    [
      "--noprofile",
      "--norc",
      "-c",
      "(( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 2) ))",
    ],
    {
      stdio: "ignore",
    },
  ).status === 0;
const FAST_SHELLS: readonly Dialect[] = BASH_FAST_PATH ? ["zsh", "bash"] : ["zsh"];
const skipsRefresh = (dialect: Dialect) => dialect === "zsh" || BASH_FAST_PATH;

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Independent expected spelling for the metadata's percent-encoded path. */
function encoded(value: string): string {
  return [...Buffer.from(value)].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
}

let fixture: string;
let other: string;
let home: string;
let wrappers: string;
let callsPath: string;
let helpersPath: string;
let session: ShellSession | undefined;
let entry: string;

function pin(dir: string, version: string): string {
  const path = join(dir, "package.json");
  writeFileSync(
    path,
    `${JSON.stringify({ devEngines: { runtime: { name: "node", version } } })}\n`,
  );
  return path;
}

function install(version: string): void {
  const directory = join(home, "v1", "node", version);
  mkdirSync(join(directory, "bin"), { recursive: true });
  writeFileSync(
    join(directory, ".jup"),
    JSON.stringify({ locator: { name: "node", reference: version }, hash: "sha1.fixture" }),
  );
  writeFileSync(join(directory, "bin", "node"), `#!/bin/sh\nprintf '${version}\\n'\n`);
  chmodSync(join(directory, "bin", "node"), 0o755);
}

/** Keep unrelated control edits outside the metadata's one-second ctime guard. */
function age(root: string): void {
  const past = new Date(Date.now() - 60_000);
  utimesSync(root, past, past);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) age(join(root, entry.name));
    else utimesSync(join(root, entry.name), past, past);
  }
}

function variables(): NodeJS.ProcessEnv {
  return {
    ...cleanEnv(),
    PATH: [dirname(process.execPath), wrappers, "/usr/bin", "/bin"].join(delimiter),
    JUP_HOME: home,
    COREPACK_HOME: home,
    // Match run() at the hook-generation boundary as well as at startup.
    COREPACK_DEFAULT_TO_LATEST: "0",
    HOME: home,
    USERPROFILE: home,
    PREFIX: home,
    npm_config_prefix: home,
  };
}

class ShellSession {
  static async start(dialect: Dialect, overrides: NodeJS.ProcessEnv = {}): Promise<ShellSession> {
    const child = spawn(
      dialect === "zsh" ? "/bin/zsh" : BASH,
      dialect === "zsh" ? ["-f"] : ["--noprofile", "--norc"],
      { cwd: fixture, env: { ...variables(), ...overrides }, stdio: ["pipe", "pipe", "pipe"] },
    );
    const shell = new ShellSession(child, dialect);
    child.on("error", (error) => shell.stderr(String(error)));
    await shell.run(await hook(dialect));
    return shell;
  }

  #buffer = "";
  #error = "";
  #waiting?: { resolve: (output: string[]) => void };

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly dialect: Dialect,
  ) {
    child.stdout.on("data", (chunk: Buffer | string) => this.#read(String(chunk)));
    child.stderr.on("data", (chunk) => {
      this.#error += String(chunk);
    });
  }

  stderr(error: string): void {
    this.#error += error;
  }

  #read(chunk: string): void {
    this.#buffer += chunk;
    if (this.#waiting === undefined) return;
    const marker = /@@JUP_READY@@\n([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^\n]*)\n/.exec(
      this.#buffer,
    );
    if (marker === null) return;
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting.resolve([
      marker[1]!,
      marker[2]!,
      marker[3]!,
      marker[4]!,
      marker[5]!,
      this.#buffer.slice(0, marker.index),
    ]);
    this.#buffer = this.#buffer.slice(marker.index + marker[0].length);
  }

  ready(): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.child.kill();
        reject(
          new Error(
            `shell did not respond; buffer=${JSON.stringify(this.#buffer)}; stderr=${JSON.stringify(this.#error)}`,
          ),
        );
      }, 5000);
      this.#waiting = {
        resolve: (output) => {
          clearTimeout(timer);
          resolve(output);
        },
      };
      if (this.#buffer !== "") {
        const buffer = this.#buffer;
        this.#buffer = "";
        this.#read(buffer);
      }
    });
  }

  async run(script: string): Promise<string[]> {
    const wait = this.ready();
    this.child.stdin.write(
      `${script}\n__jup_test_status=$?\nprintf "@@JUP_READY@@\\n%s|%s|%s|%s|%s\\n" "$PWD" "$__jup_test_status" "$(node --version 2>/dev/null)" "$PATH" "$(pwd -L)"\n`,
    );
    const result = await wait;
    if (process.env.TEST_TRACE !== undefined)
      console.log(this.dialect, JSON.stringify(script), calls());
    expect(this.#error).toBe("");
    return result;
  }

  async callback(script = ""): Promise<string[]> {
    const separator = script === "" ? "" : "; ";
    return this.run(
      `${script}${separator}${this.dialect === "bash" ? "_jup_env_prompt_command" : "_jup_env"}`,
    );
  }

  /** Invoke zsh's real chpwd hook, or the exact Bash prompt callback. */
  async cd(path: string): Promise<string[]> {
    return this.run(
      `builtin cd ${shQuote(path)} || exit${this.dialect === "bash" ? "\n_jup_env_prompt_command" : ""}`,
    );
  }

  async prompt(): Promise<string[]> {
    return this.run(this.dialect === "bash" ? "_jup_env_prompt_command" : "_jup_env");
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = new Promise((resolve) => this.child.once("exit", resolve));
    this.child.stdin.end("exit 0\n");
    await exited;
  }
}

function calls(): string[] {
  const body = readFileSync(callsPath, "utf8").trim();
  return body === ""
    ? []
    : body.split("\n").filter((line) => line.startsWith("env ") && !line.includes("--use-on-cd"));
}

function helperCalls(): string[] {
  return readFileSync(helpersPath, "utf8").trim().split("\n").filter(Boolean);
}

async function hook(dialect: Dialect): Promise<string> {
  // Instrument the copied entry itself, not a shell command wrapper. Its
  // self-command and hidden-mode dependency then match without rewriting text.
  // Count at the real entry boundary, after hook-generated PATH changes.
  writeFileSync(callsPath, "");
  writeFileSync(
    entry,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(callsPath)}, process.argv.slice(2).join(" ") + "\\n");\nimport ${JSON.stringify(pathToFileURL(BIN).href)};\n`,
  );
  const result = await run(["env", "--shell", dialect, "--use-on-cd", "--hook"], {
    cwd: fixture,
    home,
    env: variables(),
    bin: entry,
  });
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  if (dialect === "zsh") expect(result.stdout).toContain(`F:${encoded(entry)}`);
  return result.stdout;
}

function expectVersion(output: string[], directory: string, version: string): void {
  expect(output[0]).toBe(directory);
  expect(output[2]).toBe(version);
  expect(output[3]).toContain(join(home, "v1", "node", version, "bin"));
}

function fakeRefresh(name: string, body: string): string {
  const path = join(wrappers, `${name}.ts`);
  // The entry change invalidates any old cache; the fake then supplies the
  // observable refresh outcome instead of resolving another version.
  const action =
    body === "exit 1"
      ? "process.exit(1)"
      : body === "exit 0"
        ? "process.exit(0)"
        : `process.stdout.write('export PATH=/definitely/bad\\nif\\n')`;
  writeFileSync(
    path,
    `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(`${path}.log`)}, 'called\\n'); ${action}\n`,
  );
  writeFileSync(`${path}.log`, "");
  return path;
}

async function refreshUsing(path: string): Promise<void> {
  writeFileSync(entry, `import ${JSON.stringify(pathToFileURL(path).href)};\n`);
  writeFileSync(`${path}.log`, "");
}

function refreshCalls(path: string): number {
  return readFileSync(`${path}.log`, "utf8").trim().split("\n").filter(Boolean).length;
}

function writeBinaryEntry(output: string, marker: string): void {
  writeFileSync(
    entry,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(callsPath)}, process.argv.slice(2).join(" ") + "\\n");\nprocess.stdout.write(${JSON.stringify(output)});\n/* ${marker}\0${marker} */\n`,
  );
}

async function moveWithoutPrompt(path: string, dialect: Dialect): Promise<void> {
  if (dialect === "bash") await session!.run(`builtin cd ${shQuote(path)}`);
  else await session!.cd(path);
}

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), "jup-26-root-")));
  other = realpathSync(mkdtempSync(join(tmpdir(), "jup-26-other-")));
  home = realpathSync(mkdtempSync(join(tmpdir(), "jup-26-home-")));
  wrappers = realpathSync(mkdtempSync(join(tmpdir(), "jup-26-wrapper-")));
  callsPath = join(wrappers, "calls.jsonl");
  helpersPath = join(wrappers, "helpers.log");
  writeFileSync(callsPath, "");
  writeFileSync(helpersPath, "");
  entry = join(wrappers, "invoke-jup.ts");
  // None of these may run on a cache hit. They fail loudly and record the
  // attempt rather than silently supplying an answer through a subprocess.
  for (const name of [
    "stat",
    "shasum",
    "sha256sum",
    "cksum",
    "md5",
    "ls",
    "cat",
    "sed",
    "awk",
    "date",
    "readlink",
    "realpath",
  ]) {
    const path = join(wrappers, name);
    writeFileSync(path, `#!/bin/sh\nprintf '${name}\\n' >> ${shQuote(helpersPath)}\nexit 99\n`);
    chmodSync(path, 0o755);
  }
  mkdirSync(join(fixture, "child"));
  mkdirSync(join(fixture, "sibling"));
  pin(fixture, "24.21.0");
  pin(other, "25.0.0");
  install("24.21.0");
  install("25.0.0");
  age(fixture);
  age(other);
  age(home);
});

afterEach(async () => {
  await session?.stop();
  session = undefined;
  for (const path of [fixture, other, home, wrappers]) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe.skipIf(!POSIX)("env --use-on-cd cache in real POSIX shells", () => {
  it.skipIf(BASH_FAST_PATH)("keeps directory changes eager on Bash before 4.2", async () => {
    session = await ShellSession.start("bash");
    expectVersion(await session.cd(join(fixture, "child")), join(fixture, "child"), "24.21.0");
    expectVersion(await session.cd(fixture), fixture, "24.21.0");
    expect(calls()).toHaveLength(2);
    await session.prompt();
    expect(calls()).toHaveLength(2);
    expectVersion(await session.cd(join(fixture, "sibling")), join(fixture, "sibling"), "24.21.0");
    expect(calls()).toHaveLength(3);
    expect(helperCalls()).toEqual([]);
  });

  it.each(FAST_SHELLS)("keeps symlinked paths eager in %s", async (dialect) => {
    const linked = join(wrappers, "linked-project");
    symlinkSync(fixture, linked, "dir");
    session = await ShellSession.start(dialect);
    await delay(2100);
    expectVersion(await session.cd(join(fixture, "child")), join(fixture, "child"), "24.21.0");
    await session.prompt();
    let count = calls().length;
    expectVersion(await session.cd(linked), linked, "24.21.0");
    expect(calls()).toHaveLength(count + 1);
    count = calls().length;
    expectVersion(await session.cd(join(linked, "child")), join(linked, "child"), "24.21.0");
    expect(calls()).toHaveLength(count + 1);
    expect(helperCalls()).toEqual([]);
  });

  it("registers one Bash prompt callback when evaluated repeatedly", async () => {
    session = await ShellSession.start("bash");
    const registration = await hook("bash");
    await session.run(registration);
    await session.run(registration);
    const empty = await session.run(`printf '%s' "$PROMPT_COMMAND"`);
    expect(empty[5]).toBe("_jup_env_prompt_command\n");

    await session.run("PROMPT_COMMAND=_jup_test_existing_prompt");
    await session.run(registration);
    await session.run(registration);
    const existing = await session.run(`printf '%s' "$PROMPT_COMMAND"`);
    expect(existing[5]).toBe("_jup_env_prompt_command\n_jup_test_existing_prompt");
  });

  it.each(FAST_SHELLS)(
    "re-fingerprints NUL-containing dependencies without directory evidence in %s",
    async (dialect) => {
      const inputs = [
        ["empty", []],
        ["text", [97, 98, 99]],
        ["single", [0]],
        ["mixed", [97, 0, 98]],
        ["multiple", [97, 0, 0, 98]],
        ["trailing", [97, 0]],
        ["leading", [0, 97]],
      ] as const;
      const signatures = join(wrappers, "signatures");
      mkdirSync(signatures);
      session = await ShellSession.start(dialect);
      if (dialect === "bash") {
        for (const [name, bytes] of inputs)
          writeFileSync(join(signatures, name), Buffer.from(bytes));
        const script = inputs
          .map(
            ([name]) =>
              `_jup_env_signature ${shQuote(join(signatures, name))} F: || exit\nprintf '${name}=%q\\n' "$_JUP_ENV_REPLY"`,
          )
          .join("\n");
        const probed = await session.run(script);
        expect(probed[5]).toBe(
          [
            "empty=v:E0:",
            "text=v:E3:abc",
            "single=v:N0:E0:",
            "mixed=v:N1:aE1:b",
            "multiple=v:N1:aN0:E1:b",
            "trailing=v:N1:aE0:",
            "leading=v:N0:E1:a",
            "",
          ].join("\n"),
        );
      }

      // Let zsh's existing ctime guard accept the initial real resolution.
      await delay(2100);
      expectVersion(await session.cd(fixture), fixture, "24.21.0");
      await session.prompt();
      const cached = calls().length;
      await session.prompt();
      expect(calls()).toHaveLength(cached);

      const baseline = await run(["env", "--hook", "--shell", dialect], {
        cwd: fixture,
        home,
        env: variables(),
        bin: entry,
      });
      expect(baseline.stderr).toBe("");
      expect(baseline.exitCode).toBe(0);
      const times = statSync(entry);
      const listing = readdirSync(wrappers).sort();
      writeBinaryEntry(baseline.stdout, "first-before\0first-after");
      utimesSync(entry, times.atime, times.mtime);
      await delay(2100);
      let before = calls().length;
      expectVersion(await session.prompt(), fixture, "24.21.0");
      expect(calls()).toHaveLength(before + 1);
      const primed = calls().length;
      await session.prompt();
      expect(calls()).toHaveLength(primed);
      expect(helperCalls()).toEqual([]);

      const previousBin = join(home, "v1", "node", "24.21.0", "bin");
      const nextBin = join(home, "v1", "node", "25.0.0", "bin");
      writeBinaryEntry(
        baseline.stdout.replaceAll(previousBin, nextBin),
        "second-before\0second-after",
      );
      utimesSync(entry, times.atime, times.mtime);
      expect(readdirSync(wrappers).sort()).toEqual(listing);
      await delay(2100);
      before = calls().length;
      expectVersion(await session.prompt(), fixture, "25.0.0");
      expect(calls()).toHaveLength(before + 1);
      const refreshed = calls().length;
      await session.prompt();
      expect(calls()).toHaveLength(refreshed);
      expect(helperCalls()).toEqual([]);
    },
    30_000,
  );

  it.each(SHELLS)(
    "handles files, PATH and prior status in %s",
    async (dialect) => {
      session = await ShellSession.start(dialect);

      expectVersion(await session.cd(join(fixture, "child")), join(fixture, "child"), "24.21.0");
      await delay(2100);
      await session.prompt();
      expect(calls()).toHaveLength(skipsRefresh(dialect) ? 2 : 1);
      writeFileSync(helpersPath, "");
      let count = calls().length;
      if (dialect === "bash") {
        // Give both physical scopes their own exact pre/post-refresh proof.
        await session.cd(fixture);
        await session.prompt();
        expectVersion(await session.cd(join(fixture, "child")), join(fixture, "child"), "24.21.0");
        expect(helperCalls()).toEqual([]);
        count = calls().length;
      }

      // Previously learned root -> child -> root needs no resolver. Legacy Bash
      // remains eager on every directory change.
      expectVersion(await session.cd(fixture), fixture, "24.21.0");
      expectVersion(await session.cd(join(fixture, "child")), join(fixture, "child"), "24.21.0");
      expect(calls()).toHaveLength(count + (skipsRefresh(dialect) ? 0 : 2));
      expect((await session.callback("false"))[1]).toBe("1");
      expect(calls()).toHaveLength(count + (skipsRefresh(dialect) ? 0 : 2));
      if (skipsRefresh(dialect)) expect(helperCalls()).toEqual([]);
      count = calls().length;

      // Rewriting a manifest need not modify its directory. Preserve mtime too:
      // ctime/signature checks, rather than directory mtimes alone, must catch it.
      const manifest = join(fixture, "package.json");
      const times = statSync(manifest);
      pin(fixture, "25.0.0");
      utimesSync(manifest, times.atime, times.mtime);
      await delay(2100);
      expectVersion(await session.cd(join(fixture, "sibling")), join(fixture, "sibling"), "25.0.0");
      expect(calls()).toHaveLength(count + 1);
      expectVersion(await session.cd(fixture), fixture, "25.0.0");
      // Legacy Bash always resolves once the directory changed; its previous
      // call was in the sibling. A cached shell may resolve more than once to
      // establish a new pre/post-refresh proof after the manifest change.
      expect(calls()).toHaveLength(count + (dialect === "zsh" ? 1 : 2));

      count = calls().length;
      await session.run("PATH=/usr/bin:/bin");
      expectVersion(await session.cd(join(fixture, "child")), join(fixture, "child"), "25.0.0");
      expect(calls()).toHaveLength(count + 1);
      expectVersion(await session.cd(fixture), fixture, "25.0.0");
      // The restored Bash root still has the PATH snapshot from before the
      // caller's edit, so it resolves once; zsh already shares the new proof.
      // Legacy Bash is eager for both directory transitions.
      expect(calls()).toHaveLength(count + (dialect === "zsh" ? 1 : 2));
      if (skipsRefresh(dialect)) {
        expect(helperCalls()).toEqual([]);
        const learned = calls().length;
        await session.prompt();
        expect(calls()).toHaveLength(learned);
      }
    },
    30_000,
  );

  it.each(FAST_SHELLS)(
    "%s learns unseen directories once and revisits roots and children without jup",
    async (dialect) => {
      session = await ShellSession.start(dialect);
      expectVersion(await session.cd(fixture), fixture, "24.21.0");
      await delay(2100);
      await session.prompt();
      const firstChild = await session.cd(join(fixture, "child"));

      expectVersion(
        await session.cd(join(fixture, "sibling")),
        join(fixture, "sibling"),
        "24.21.0",
      );
      if (dialect === "bash") await session.prompt(); // first child proofs
      expectVersion(await session.cd(join(fixture, "child")), join(fixture, "child"), "24.21.0");
      expectVersion(firstChild, join(fixture, "child"), "24.21.0");
      // The first child's dependency set differed from its parent's. On Bash,
      // its revisit completes the exact pre/post proof without subset matching.
      const learned = calls().length;
      await session.prompt();
      expect(calls()).toHaveLength(learned);
      await session.cd(join(fixture, "child"));
      await session.cd(fixture);
      await session.cd(join(fixture, "sibling"));
      await session.prompt();
      expect(calls()).toHaveLength(learned);

      const nested = join(fixture, "nested");
      mkdirSync(nested);
      pin(nested, "25.0.0");
      await delay(2100);
      let before = calls().length;
      expectVersion(await session.cd(nested), nested, "25.0.0");
      expect(calls()).toHaveLength(before + 1);
      expectVersion(await session.cd(fixture), fixture, "24.21.0");
      expectVersion(await session.cd(nested), nested, "25.0.0");
      expect(calls()).toHaveLength(before + 3);

      // Another project is a different cache scope even between two callbacks.
      before = calls().length;
      expectVersion(await session.cd(other), other, "25.0.0");
      expectVersion(await session.cd(fixture), fixture, "24.21.0");
      expect(calls()).toHaveLength(before + 2);
    },
    30_000,
  );

  it.each(FAST_SHELLS)(
    "tracks known, newly introduced and unsafe environment settings in %s",
    async (dialect) => {
      session = await ShellSession.start(dialect);
      await delay(2100);
      expectVersion(await session.cd(join(fixture, "child")), join(fixture, "child"), "24.21.0");
      if (dialect === "bash") await session.prompt(); // establish the initial exact proof
      expect(calls()).toHaveLength(dialect === "bash" ? 2 : 1);

      for (const [name, value] of [
        ["COREPACK_DEFAULT_TO_LATEST", ""],
        ["JUP_ISSUE_26_FUTURE", "new"],
      ]) {
        const before = calls().length;
        await session.run(`export ${name}=${shQuote(value!)}`);
        await session.prompt();
        await session.prompt();
        expect(calls()).toHaveLength(before + 1);
        await session.run(`unset ${name}`);
        await session.prompt();
        expect(calls()).toHaveLength(before + 2); // set -> unset
        await session.prompt();
        expect(calls()).toHaveLength(before + 2);
      }

      for (const name of ["JUP_HOME", "JUP_SPEC_FILE", "JUP_ENV_FILE"]) {
        const before = calls().length;
        await session.run(`export ${name}=relative`);
        await session.prompt();
        expect(calls()).toHaveLength(before + 1);
        await session.prompt();
        expect(calls()).toHaveLength(before + 2); // unsafe evidence stays eager
        await session.run(`unset ${name}`);
        const removing = calls().length;
        expectVersion(await session.prompt(), join(fixture, "child"), "24.21.0");
        // Bash may restore the proved pre-unsafe scope immediately or perform
        // one fresh resolution, depending on the unsafe setting's output.
        // Either way the next unchanged prompt must be a real cache hit.
        if (dialect === "bash") expect(calls().length - removing).toBeLessThanOrEqual(1);
        else expect(calls()).toHaveLength(removing + 1);
        const restored = calls().length;
        await session.prompt();
        expect(calls()).toHaveLength(restored);
      }
    },
    30_000,
  );

  it.each(FAST_SHELLS)(
    "refreshes %s on lockfile, range-store and install-entry changes",
    async (dialect) => {
      session = await ShellSession.start(dialect);
      pin(fixture, ">=24 <26");
      const lock = join(fixture, "jup.lock");
      writeFileSync(
        lock,
        JSON.stringify({ version: 1, resolutions: { "node@>=24 <26": { resolved: "24.21.0" } } }),
      );
      await delay(2100);
      expectVersion(await session.cd(join(fixture, "child")), join(fixture, "child"), "24.21.0");
      await session.prompt();
      expect(calls()).toHaveLength(dialect === "bash" ? 2 : 1);
      let count = calls().length;
      const proveChangedEvidence = async () => {
        if (dialect !== "bash") return;
        // A changed dependency set cannot reuse its old pre/post fingerprint.
        // The next prompt performs that learning refresh exactly once.
        await session!.prompt();
        expect(calls()).toHaveLength(++count);
      };

      const times = statSync(lock);
      writeFileSync(
        lock,
        JSON.stringify({ version: 1, resolutions: { "node@>=24 <26": { resolved: "25.0.0" } } }),
      );
      utimesSync(lock, times.atime, times.mtime);
      await delay(2100);
      expectVersion(await session.prompt(), join(fixture, "child"), "25.0.0");
      expect(calls()).toHaveLength(++count);
      await proveChangedEvidence();

      pin(fixture, "24");
      rmSync(lock);
      await delay(2100);
      expectVersion(await session.prompt(), join(fixture, "child"), "24.21.0");
      expect(calls()).toHaveLength(++count);
      await proveChangedEvidence();

      install("24.22.0");
      await delay(2100);
      expectVersion(await session.prompt(), join(fixture, "child"), "24.22.0");
      expect(calls()).toHaveLength(++count); // the store-scanned range saw a new version
      await proveChangedEvidence();
      await session.prompt();
      expect(calls()).toHaveLength(count);

      const marker = join(home, "v1", "node", "24.22.0", ".jup");
      const goodMarker = readFileSync(marker, "utf8");
      writeFileSync(marker, JSON.stringify({ ...JSON.parse(goodMarker), bin: { node: "node" } }));
      const reindexed = await session.prompt();
      expect(calls()).toHaveLength(++count);
      expect(reindexed[3]!.split(delimiter)[0]).toBe(join(home, "v1", "node", "24.22.0"));
      await proveChangedEvidence();

      writeFileSync(marker, goodMarker);
      await delay(2100);
      expectVersion(await session.prompt(), join(fixture, "child"), "24.22.0");
      expect(calls()).toHaveLength(++count);
      expectVersion(await session.cd(fixture), fixture, "24.22.0");
      expect(calls()).toHaveLength(count + (dialect === "bash" ? 1 : 0));

      const metadata = await run(["env", "--hook", "--shell", dialect], {
        cwd: fixture,
        home,
        env: variables(),
      });
      expect(metadata.stderr).toBe("");
      expect(metadata.stdout).toContain(`F:${encoded(BIN)}`);
      expect(metadata.stdout).toContain("_JUP_ENV_CACHE_VALID_UNTIL=");
      expect(metadata.stdout).toContain("_JUP_ENV_CACHE_JUP=");
    },
    30_000,
  );

  it.each(FAST_SHELLS)("uses the same hidden metadata contract in %s", async (dialect) => {
    const result = await run(["env", "--hook", "--shell", dialect], {
      cwd: fixture,
      home,
      env: variables(),
    });
    const zsh =
      dialect === "zsh"
        ? result
        : await run(["env", "--hook", "--shell", "zsh"], {
            cwd: fixture,
            home,
            env: variables(),
          });
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(zsh.stdout);
    expect(result.stdout).toContain(`F:${encoded(BIN)}`);
    expect(result.stdout).toContain("typeset -gA _JUP_ENV_REGISTERED_SETTINGS");
    expect(result.stdout).not.toContain("--use-on-cd");
  });

  it.each(FAST_SHELLS)(
    "uses valid memo resolutions and refreshes their expiry in %s",
    async (dialect) => {
      pin(fixture, "^24.0.0");
      install("24.20.0");
      mkdirSync(join(fixture, "node_modules", ".jup"), { recursive: true });
      const descriptor = { name: "node", range: "^24.0.0" };
      writeCachedResolution(
        fixture,
        descriptor,
        { name: "node", reference: "24.20.0" },
        "sha1.fixture",
        true,
      );
      age(fixture);
      age(home);
      const memoPath = join(fixture, "node_modules", ".jup", "jup.lock");
      const cachedDocument = JSON.parse(readFileSync(memoPath, "utf8")) as {
        resolutions: Record<string, { expires?: number }>;
      };
      const expiry = Object.values(cachedDocument.resolutions)[0]!.expires!;

      const shell = await ShellSession.start(dialect);
      session = shell;
      await delay(2100);
      expectVersion(await shell.prompt(), fixture, "24.20.0");
      await shell.prompt();
      const cached = calls().length;
      await shell.prompt();
      expect(calls()).toHaveLength(cached);
      expect(helperCalls()).toEqual([]);

      const metadata = await run(["env", "--hook", "--shell", dialect], {
        cwd: fixture,
        home,
        env: variables(),
        bin: entry,
      });
      expect(metadata.stderr).toBe("");
      expect(metadata.stdout).toContain(encoded(memoPath));
      expect(metadata.stdout).toContain(`_JUP_ENV_CACHE_VALID_UNTIL=${Math.floor(expiry / 1000)}`);

      Object.values(cachedDocument.resolutions)[0]!.expires = Date.now() - 1000;
      writeFileSync(memoPath, `${JSON.stringify(cachedDocument)}\n`);
      const staleMetadata = await run(["env", "--hook", "--shell", dialect], {
        cwd: fixture,
        home,
        env: variables(),
        bin: entry,
      });
      expect(staleMetadata.stdout).toContain("_JUP_ENV_CACHE_VALID_UNTIL=1");
      await delay(2100);
      expectVersion(await shell.prompt(), fixture, "24.21.0");
      const expired = calls().length;
      expectVersion(await shell.prompt(), fixture, "24.21.0");
      expect(calls()).toHaveLength(expired + 1);
    },
    30_000,
  );

  it.each(FAST_SHELLS)(
    "expires a recorded default's real validity interval in %s",
    async (dialect) => {
      writeFileSync(join(fixture, "package.json"), "{}\n");
      writeFileSync(
        join(home, "lastKnownGood.json"),
        JSON.stringify({
          node: "24.21.0",
          "#stamps": { node: Date.now() },
        }),
      );
      const shims = join(wrappers, "shims");
      mkdirSync(shims);
      writeFileSync(join(shims, "node"), "#!/bin/sh\n# @jup-shim\n");
      session = await ShellSession.start(dialect);
      await session.run(
        `export JUP_SHIM_DIRECTORY=${shQuote(shims)} COREPACK_ENABLE_NETWORK=0 JUP_DEFAULT_TTL=0.002`,
      );
      if (dialect === "zsh") await delay(2200);
      expectVersion(await session.prompt(), fixture, "24.21.0");
      await session.prompt();
      // Bash needs one stable observation after its first pre/post proof.
      expect(calls()).toHaveLength(dialect === "bash" ? 2 : 1);

      await delay(8000);
      expectVersion(await session.prompt(), fixture, "24.21.0");
      expect(calls()).toHaveLength(dialect === "bash" ? 3 : 2);
      await session.prompt();
      expect(calls()).toHaveLength(dialect === "bash" ? 4 : 3); // expired answers never prime
    },
    30_000,
  );

  it.each(FAST_SHELLS)(
    "%s caches no-project paths within discovery boundaries without losing invalidation",
    async (dialect) => {
      rmSync(join(fixture, "package.json"), { force: true });
      const shims = join(fixture, "project-less/shims");
      mkdirSync(shims, { recursive: true });
      writeFileSync(join(shims, "node"), "#!/bin/sh\n# @jup-shim\n");
      chmodSync(join(shims, "node"), 0o755);
      writeFileSync(
        join(home, "lastKnownGood.json"),
        JSON.stringify({ node: "24.21.0", "#stamps": { node: "pinned" } }),
      );
      const shell = await ShellSession.start(dialect, { JUP_SHIM_DIRECTORY: shims });
      session = shell;
      await delay(2100);

      const learn = async (directory: string): Promise<void> => {
        expectVersion(await shell.cd(directory), directory, "24.21.0");
        await shell.prompt();
        const previous = calls().length;
        expectVersion(await shell.prompt(), directory, "24.21.0");
        expect(calls()).toHaveLength(previous);
      };
      for (const directory of [shims, join(fixture, "child"), fixture]) await learn(directory);

      for (const directory of [join(fixture, "child"), shims, fixture]) {
        const previous = calls().length;
        expectVersion(await shell.cd(directory), directory, "24.21.0");
        expect(calls()).toHaveLength(previous);
        expectVersion(await shell.prompt(), directory, "24.21.0");
        expect(calls()).toHaveLength(previous);
        expect(helperCalls()).toEqual([]);
      }

      const envFile = join(fixture, ".jup.env");
      writeFileSync(envFile, "COREPACK_ENABLE_NETWORK=1\n");
      await delay(2100);
      expectVersion(await shell.prompt(), fixture, "24.21.0");
      const configured = calls().length;
      await shell.prompt();
      expect(calls()).toHaveLength(configured);

      const sameSecond = statSync(envFile);
      writeFileSync(envFile, "JUP_DEFAULT_TTL=0.002\n");
      utimesSync(envFile, sameSecond.atime, sameSecond.mtime);
      expectVersion(await shell.prompt(), fixture, "24.21.0");
      expect(calls()).toHaveLength(configured + 1);
      // The invalidation blocked priming on a fresh ctime. Warm up only after
      // that safety window, then require another unchanged prompt to be free.
      await delay(2100);
      await shell.prompt();
      const warmed = calls().length;
      await shell.prompt();
      expect(calls()).toHaveLength(warmed);

      install("24.20.0");
      pin(fixture, "24.20.0");
      await delay(2100);
      expectVersion(await shell.cd(join(fixture, "child")), join(fixture, "child"), "24.20.0");
      // No-project lookups become a new, real project here. The first refresh
      // learns that project's independent cache scope; unchanged prompts in it
      // must then skip jup.
      await shell.prompt();
      const learnedProject = calls().length;
      await shell.prompt();
      expect(calls()).toHaveLength(learnedProject);

      mkdirSync(join(other, "project", ".git"), { recursive: true });
      pin(join(other, "project"), "24.21.0");
      await delay(2100);
      expectVersion(await shell.cd(join(other, "project")), join(other, "project"), "24.21.0");
      expectVersion(await shell.cd(join(fixture, "child")), join(fixture, "child"), "24.20.0");
    },
    30_000,
  );

  it.each(SHELLS)(
    "preserves status and PATH through failed, empty and malformed %s refreshes",
    async (dialect) => {
      session = await ShellSession.start(dialect);
      if (dialect === "zsh") await delay(2100);
      await session.cd(join(fixture, "child"));
      const goodPath = (await session.prompt())[3]!;
      const previousStatus = await session.callback("(exit 43)");
      expect(previousStatus[1]).toBe("43");
      expectVersion(previousStatus, join(fixture, "child"), "24.21.0");
      expect((await session.callback("(exit 42)"))[1]).toBe("42");

      const failed = fakeRefresh("failed", "exit 1");
      await refreshUsing(failed);
      await moveWithoutPrompt(fixture, dialect);
      let before = refreshCalls(failed);
      const firstFailure = await session.callback("(exit 42)");
      expect(firstFailure[1]).toBe("42");
      expect(firstFailure[3]).toBe(goodPath);
      expect(refreshCalls(failed)).toBe(before + 1);
      const secondFailure = await session.callback("(exit 7)");
      expect(secondFailure[1]).toBe("7");
      expect(secondFailure[3]).toBe(goodPath);
      // Fast shells validate on every prompt; legacy Bash retains its original
      // same-directory early return until another directory transition.
      expect(refreshCalls(failed)).toBe(before + (skipsRefresh(dialect) ? 2 : 1));
      expect((await session.prompt())[3]).toBe(goodPath);

      const empty = fakeRefresh("empty", "exit 0");
      await refreshUsing(empty);
      await moveWithoutPrompt(join(fixture, "sibling"), dialect);
      before = refreshCalls(empty);
      expect((await session.callback("(exit 38)"))[1]).toBe("38");
      expect(refreshCalls(empty)).toBe(before + 1);
      expect((await session.prompt())[3]).toBe(goodPath);
      expect(refreshCalls(empty)).toBe(before + (skipsRefresh(dialect) ? 2 : 1));

      const malformed = fakeRefresh(
        "malformed",
        `printf 'export PATH=/definitely/bad\\nif\\n'\nexit 0`,
      );
      await refreshUsing(malformed);
      await moveWithoutPrompt(fixture, dialect);
      before = refreshCalls(malformed);
      const result = await session.callback("(exit 42)");
      expect(result[1]).toBe("42");
      expect(result[3]).toBe(goodPath);
      expect(refreshCalls(malformed)).toBe(before + 1);
      expect((await session.prompt())[3]).toBe(goodPath);
      expect(refreshCalls(malformed)).toBe(before + (skipsRefresh(dialect) ? 2 : 1));

      await hook(dialect);
      await moveWithoutPrompt(join(fixture, "child"), dialect);
      const recovered = await session.callback("(exit 9)");
      expect(recovered[1]).toBe("9");
      expectVersion(recovered, join(fixture, "child"), "24.21.0");
    },
    30_000,
  );
});
