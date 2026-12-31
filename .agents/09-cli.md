# 09 — Command Surface

This is the complete surface. Anything not here is out of scope (§01.7).
`--help` prints it; `src/commands/usage.ts` holds the text.

```
jup <binary>[@<version>] [...args]     proxy mode (§01.2)
jup <script> [...args]                 §09.17, and so §09.16

jup cache clean [--all]
jup cache clear [--all]
jup cache install
jup cache install -g|--global [--cache-only] [...name[@<version>] | <file>.tgz]
jup cache list [--json]
jup disable [--install-directory <path>|--system] [--exclude <name>] [...name]
jup enable  [--install-directory <path>|--system] [--all] [--exclude <name>] [--force] [...name]
jup env [--shell <bash|zsh|fish|powershell>] [--json] [--use-on-cd]
jup info [--json]
jup info --store-path [<name>]
jup install [...args]
jup pack [--json] [-o|--output <path>] [...name[@<version>]]
jup run [...args]
jup self-install [--install-directory <path>|--system] [--force]
jup self-upgrade [--install-directory <path>|--system] [--force]
jup up  [--here] [--no-integrity] [--lock]
jup use [--here] [--no-integrity] [--lock] <name[@<version>]>
jup --version
jup --help | -h | help
```

Three flags apply to every mutating command:

* `--here` limits project changes to `cwd`'s own manifest; otherwise the search
  stops at a workspace root (§03.1).
* `--no-integrity` writes only the version and removes any existing digest.
  Otherwise, `devEngines` stores the digest in `integrity`, while the top-level
  `packageManager` stores it in `<version>+<algo>.<hex>`. Both forms are read the
  same way (§03.7).
* `--lock` records the release a range resolved to in a committed
  `jup.lock`, creating the file if the project has none. Without it the
  resolution goes to the host-local memo instead — but a project that already
  commits a `jup.lock` has one refreshed either way, its existence being the
  same opt-in `up` reads (§04.4). Only range and tag pins record resolutions, so
  the flag does nothing for an exact pin. `JUP_FROZEN_LOCKFILE=1` refuses the
  run wherever the committed file would change.

Every mutating command prints each path it changed.

## 9.1 Pattern resolution (`cache install`, `pack`, `up`, `use`)

```
patterns given → load ONLY the env file (envOnly, §03.2)
                 parse each with requireVersion: false
no patterns    → discover the project spec
    NoProject → "Couldn't find a project in the local directory …"
    NoSpec    → "The local project doesn't feature a 'packageManager' field nor …"
    Found     → [lookup.range ?? lookup.getSpec()]
```

`lookup.range ?? getSpec()` prefers a declared `devEngines.…​.version` range over
the top-level `packageManager` pin — the same order §3.3 reads them in — which is
what lets `up` follow a declared range across majors (§9.4).

## 9.2 `cache install`

Resolves the project's spec (tags allowed), prints `Adding <name>@<ref> to the
cache...`, and installs it. It does **not** touch `lastKnownGood.json`. It reads
`jup.lock` through the same path the proxy does, so a warmed Docker layer and the
run it warms cannot disagree about which version the files name. Exit 0, stderr
empty.

## 9.3 `cache install -g` / `--global`

Accepts a mixed list of specs and `.tgz` archive paths; `--cache-only` downloads
and extracts without making anything the default.

For a spec: resolve (tags allowed), print `Installing <name>@<ref>...` (or
`Adding … to the cache...` with `--cache-only`), install, and — unless
`--cache-only` — set the last-known-good **unconditionally**. Unlike §04.8's
guarded bump, `cache install -g yarn@1.0.0` sets the default to 1.0.0 even when the
current default is 4.x.

For an archive: §07.10.

## 9.4 `up`

No positional arguments. Updates the project's pin.

**When the project declares a range** — in `devEngines.packageManager.version`,
or in `packageManager` where the member names no version (§3.3) — `up`
refreshes the recorded resolution in `jup.lock` and leaves the field alone. The
range is the user's statement of intent, and there is no second, major-confining
resolve because a range already says how far the user will move. `^2.0.0` derived
from a `~2.1.0` pin would pick a version the pin itself rejects. The memo for
that key is retired at the same time.

`up` refreshes that file; it creates one only under `--lock` (§04.4). On a
project with no `jup.lock` and no flag the resolution goes to the memo instead,
no path is printed — nothing committed changed — and `JUP_FROZEN_LOCKFILE=1` does
not bind a run that writes nothing. Where the file *is* there, or the flag asks
for one, the freeze makes the write a hard error. A dist-tag pin is refused
either way.

**Otherwise** — an exact pin — two resolves, both with `useCache: false` and tags
**not** allowed:

```
resolved := resolve(descriptor)            # null → "Failed to successfully resolve …"
highest  := resolve(^major(resolved).0.0)  # null → "Failed to find the highest release …"
install, write the pin, run the tool's `use` command (§9.5)
```

The second resolve is what confines the update to the current major line.
`useCache: false` on both is required — with the cache consulted, `up` would
return the installed version and never update anything.

Note the interaction with §9.1: when the descriptor came from a `devEngines` range
spanning majors (`1.x || 2.x`), the *first* resolve has already crossed the
boundary and the second pins the major it landed in. A declared range can
therefore carry `up` across a major; a bare `packageManager` pin cannot. The
range survives this because `up` takes the branch above and writes no pin — only
an explicit `jup use <exact>` replaces a declared range (§3.7).

A non-semver pin is refused: "The 'jup up' command can only be used when your
project's packageManager field is set to a semver version or semver range".

## 9.5 `use <pattern>`

Parse the pattern (`requireVersion: false`), resolve it with tags allowed and
`useCache: false`, print `Installing <name>@<ref> in the project...`, install,
then write the pin (§03.7).

**A typed semver range** — so neither a bare `jup use pnpm` nor a dist-tag — goes
into the field as written, and the version it resolved to is recorded. Under
`--lock`, or in a project that already commits one, that record is
`jup.lock` beside the manifest: both paths are printed, and the digest goes to
the lockfile rather than the field. Otherwise it is the memo, and only the
manifest path is printed. Either way the replaced key's resolution is retired,
and `JUP_FROZEN_LOCKFILE=1` refuses the command *before* it resolves wherever the
committed file would change. Every other pattern pins exactly.

Then, if the resolved band declares `commands.use`:

```
JUP_MIGRATE_FROM := the previous pin, or "unknown"
stdout: a blank line
run the tool: argv = commands.use            # e.g. ["yarn", "install"]
```

So `jup use yarn@4` prints the banner, a blank line, then everything `yarn
install` prints. With no `commands.use` the command returns 0 after writing —
which is every `use` of a runtime, so `jup use node@22` writes
`devEngines.runtime` and stops there.

`jup install` (§09.15) is the same handover without the pin.

Behaviours worth knowing, all test-asserted:

* An existing **malformed** `packageManager` (a range, a bare name, a trailing
  `@`, a non-string) does not block `use`; it is overwritten. This is why spec
  parsing is lazy (§03.1).
* If no `package.json` exists anywhere, one is created at `cwd`.
* If the project root is an ancestor of `cwd`, the ancestor's manifest is updated
  — unless `--here`.
* The written pin carries a digest computed from the actual downloaded bytes,
  whatever algorithm the input pattern used — except for a per-host tool, where
  no digest reaches the manifest (§02.4).
* A `devEngines` **name** mismatch surfaces through `writePin`'s check and routes
  through `onFail`. With the default, the banner has *already* reached stdout, so
  the failure prints underneath it — banner, then `Usage Error: …`, then a blank
  line and the usage line, all on stdout, stderr empty, exit 1. A version outside
  a declared range is *not* a mismatch here: the write replaces that range (§3.7),
  so there is nothing left for the pin to violate.

## 9.6 `pack`

Resolve each pattern (tags allowed), install it, set it as last-known-good, and
tar the resulting store subtrees rooted at the install folder into
`--output` (default `./jup.tgz`). `--json` prints the output path as JSON instead
of the human log.

`pack` updating last-known-good is deliberate: you pack what you intend to run.

## 9.7 `cache clean` / `clear` / `list`

`clean` and `clear` are aliases; behaviour and output are in §07.9. `cache list`
is the store half of `info` — the installed versions per tool, with `--json`
sharing `info`'s report shape. `cache install` is §09.2 and §09.3; it is dispatched
ahead of these three because it carries its own flags and positionals.

## 9.8 `enable` / `disable`

§10 defines directory selection, validation, target expansion, ownership,
replacement, restoration, output and idempotency. `--exclude <name>` removes a
name from the default set (`--exclude npm` being the common case), and `enable
--all` widens that set to every entry the table has, opt-outs included — the set
a bare `disable` already covers (§10.7). `--all` takes no names beside it.

## 9.9 `info`

The report — every form of the command **except** `--store-path` below — prints,
with **no request of any kind** and no process but this one, what the next run
would do and why:

* the project — which manifest or version file speaks, which field carries the
  pin, whether the spec is exact, a range, a tag or a URL, and why it cannot be
  used when it cannot;
* the recorded resolution and the memo, read through the same range gate and
  expiry rule a run applies, so it reports what the next run would accept — for a
  per-host tool it prints the whole host map;
* what the next run would resolve to, following §01.3's own order — `declared`
  where the answer is the package manager's own committed lockfile (§04.4),
  which is also named on its own line under `Lockfile`, and `inferred` where the
  project declares no spec and that same file's `lockfileVersion` names the major
  that wrote it (§04.6), with the range it implies given as the reason;
* every installed version, every shim and what each name on `PATH` currently
  resolves to — including entries that are not shimmed by default, because for
  `bun` the interesting answer is usually someone else's install;
* the recorded global defaults, each annotated `(pinned)` or `(expired)` when
  §04.6's TTL has something to say about it — a healthy entry is annotated with
  nothing, because a report is read to find the unexpected;
* the effective `.npmrc` settings with the file and key that supplied each, and
  what TLS verification the next request would do and who decided;
* the environment snapshot, taken **before** the env file is applied. Credentials
  (`*_TOKEN`, `*_PASSWORD`, `*_USERNAME`) are reported as present, never printed;
  long values are elided;
* the **project inputs** — every file §03.1's discovery consults, absolute, in
  walk order, each labelled as a manifest, a version file, an env file, the
  lockfile or the package manager's own lockfile (§04.4, listed only where it
  answers), with the tool it speaks for, whether it is there, and whether it is
  the one of its kind the walk chose. Candidates that are **absent** are listed
  too, and are the point rather than noise: this is the set a CI cache key is
  built over, and such a key has to move when a file that was not there appears.
  The version file's name comes from §02's table, so `.nvmrc` is not spelled
  anywhere a cache key can drift from it, and the manifest listed as selected is
  the one the walk climbed to — which in a workspace is not the one the job is
  standing in. The walk reported runs from `cwd` out to that selection; above it
  §03.1 had nothing left to find, and stopping there keeps a home directory out
  of somebody's cache key. The memo under `node_modules` is not an input: it is
  derived state, restored with `node_modules` or not at all.

`--json` emits the same report with a `version` field, bumped only for a breaking
shape change. Adding a field is not one, so a reader ignores what it does not
know.

### `--store-path [<name>]`

A different command wearing `info`'s name, and the one part of §09.9 that is not
the report. It answers where **the manager's own** dependency store is — the
directory a CI job caches beside `JUP_HOME`, which holds jup's programs and not
theirs. With no name it asks the tool §09.1's discovery selects; with one it asks
that entry.

```
name    := <name> given, else §09.1's discovery
    NoProject / NoSpec → §12.10's two project errors
    a name the table does not know → §12.4's "isn't supported by this jup build"
commands := the entry's storeCommands (§02.5), in order; none → print nothing
version  := §04.1's order without step 5 — the recorded resolution or the memo,
            else the store probed against the pin, else the recorded default,
            else the built-in one. Not installed → print nothing
for each command: run it, take stdout's last non-empty line
    exit 0, and the line is an absolute path → print it, exit 0
    anything else — including the literal `undefined` → the next command
none answered → print nothing, exit 0
```

Three properties are the contract, and the shell script this replaced is what
each is for:

* **One absolute path on stdout, or nothing, and always exit 0.** Cache discovery
  is optional; a job that asks must not fail because the answer is "there
  isn't one". Only a request that cannot mean anything — an unknown name, or no
  name where §09.1 finds no pin — is a `UsageError` (§12.1).
* **The last line**, because a manager's own notices arrive before its answer.
* **`undefined` is not a path.** Yarn Classic prints it for Berry's
  `cacheFolder`, which is exactly why `storeCommands` is a chain: the sentinel
  advances to the next candidate rather than being normalised by every caller.

It **resolves and installs nothing**: the probe runs what the store already
holds, so a cold machine prints nothing rather than downloading a package manager
from a diagnostic command. `jup cache install` is the step that makes it answer,
and the order the CI action uses. This is also why `--store-path` is refused
together with `--json`: the report is a versioned document and this is one line
for a shell, and there is no shape that is both.

## 9.10 `--version`, `--help`

`--version`/`-v` prints jup's own version; `--help`/`-h`/`help` prints the
surface above. The synopsis lists only the long spelling of each; the short and
bare forms are aliases corepack also accepts, kept so a hand or a script that
reaches for `-v` is not met with `Unknown command`. Both are ordinary management
commands and are shadowed by proxy mode: `jup yarn --version` is a *proxy*
invocation and prints Yarn's version.

## 9.11 Under corepack's name

**`install` under corepack's name.** On jup's own surface `install` is §09.15,
which runs the project package manager's install command. Invoked through
`corepack` — meaning `bin/corepack.mjs` ran, which §10.9 makes the only reliable
statement of that —
`install` and `install -g` are rewritten to `cache install` and
`cache install -g` before dispatch, so a Dockerfile or CI job written against
corepack keeps working. The rewrite happens in `runMain`, ahead of both the
dispatch switch and §12.1's presenter, so a failure inside prints the `cache`
usage line rather than the generic one.

It maps command spellings and nothing else. In particular it does not carry the
hatches `test/corepack/_runCli.ts` sets: §06's verification and §05.4's download
notice are the same under both names, because a security posture chosen by which
symlink was typed is one nobody chose. See `RunOptions.corepackCompat`.

**`prepare` and `hydrate`.** Corepack's two deprecated commands, live under
`corepack` and only there. They are not aliases: each keeps corepack's own
defaults, because both defaults are the kind a rewrite would change silently.

```
corepack prepare [--activate] [--json] [-o,--output[=<path>]] [...name[@<version>]]

with no patterns: §09.1's project lookup, exactly as `pack` does
per pattern:
    stdout: `Preparing <name>@<range>...`               the range the *user* typed
        or: `Preparing <name>@<range> for immediate activation...`   with --activate
    install it, cache-only (§09.2 — no §04.8 bump)
    with --activate: record the default, hash-bearing, pinned (§04.5)
with -o or --output: §07.10's archive, named `corepack.tgz` unless `=<path>` says otherwise
    stdout: `Packing the selected tools in <basename>...`, then `All done!`
--json: the output path alone, and nothing else — every line above is suppressed
```

```
corepack hydrate [--activate] <fileName>

§07.10's extraction and promotion, unchanged, one archive only
per subtree: stdout: `Hydrating <name>@<reference>...`
                 or: `Hydrating <name>@<reference> for immediate activation...`
    with --activate: record the default (§09.3's write, opt-in here)
stdout: `All done!`
```

Three differences from the jup spellings that cover the same ground, and each is
why the words are implemented rather than rewritten to them:

* `prepare` writes an archive **only** for `-o`; `pack` (§09.6) always writes one.
* `prepare` records a default **only** for `--activate`; `pack` records
  unconditionally. `hydrate` likewise, where `cache install -g <file>.tgz`
  (§09.3) records unless `--cache-only` — the opposite default, over the file
  that decides which version the machine runs next.
* `prepare -o`'s default name is `corepack.tgz`, not `pack`'s `jup.tgz`. It is
  the name the `hydrate` on the far side of a CI artifact upload was written to
  expect.

`-o`/`--output` follows clipanion's `tolerateBoolean`, which is corepack's own
parser: bare `-o` means the default name, `-o=<path>` names the file, and
`-o <path>` does **not** bind — the path stays a positional and is read as a
spec, so corepack answers `Unsupported package manager specification (<path>)`
and so does jup. Faithful rather than convenient: a flag that meant something
else here is the one thing a compatibility command must not be.

On **jup's own surface** both words stay §09.17 script names. `prepare` is an npm
lifecycle script, and `jup prepare` runs it; neither word takes a `USAGE_LINES`
entry, and their synopses live in `COREPACK_USAGE_LINES` — spelled `$ corepack`,
consulted only when `RunOptions.corepackCompat` is set — so a `jup prepare` that
cannot find a project still prints the generic line.

## 9.12 `self-install`

Installs **jup itself**: copies the running installation into the store and puts
jup's own two names on `PATH`.

```
payload := the running installation — <root>/dist, <root>/bin, <root>/package.json
           a source checkout (no dist/, no bin/) → UsageError naming what it looked for
hash    := digest over the payload's (relative path, mode bit, bytes)

stdout: `Installing jup@<version>...`
unless the store's marker already records that hash:
    stage the payload, write its marker, promote it (§07.11)
stdout: `jup <version> -> <home>/self/<version>`
install the shims (§10.9) into §10.5's directory
stdout: `<names> -> <install directory>`      omitted when nothing was installed
verify the result is what `PATH` resolves
```

It resolves nothing, opens no socket and never reads the project: the bytes it
installs are the ones already running, which is the only way a command that
installs jup can be run by the jup it installs. It does not touch
`lastKnownGood.json` — jup is not a table entry.

Both halves are idempotent. An unchanged payload writes nothing, and a correct
shim is left alone (§10.3). The digest is what makes the first true, and also
what makes a *changed* payload at the same version replace what is there — the
case §07.5's promotion alone would treat as a lost race.

`--force` takes a name another tool owns, which is what replacing a Node-bundled
`corepack` needs.

## 9.13 `self-upgrade` (also spelled `upgrade`)

§9.12 with the payload fetched from the registry rather than copied. It is the
only command that installs **jup** from the network, and the only one whose
artifact is not a table entry.

```
version+digest := §04.6's `latest` lookup for jup's own package
    signature-verified, refused outright with no verification tier
    NOT release-age gated (§04.1) — the gate filters implicit choices among table
      entries, and this is an explicit request for jup's own release
    a non-semver answer → UsageError naming what the registry said
version older than the running one → say so on stdout, exit 0, install nothing
stdout: `Installing jup@<version>...`
unless <home>/self/<version> holds a readable marker:
    metadata → tarball URL (§07.3), download notice (§05.4)
    one pass: hash the stream while extracting it (strip 1)
    digest mismatch → discard, install nothing
    the archive must contain dist/ and the bin/ CLI entry both names point at,
      otherwise UsageError — a registry publishing something else under our name
    grant the execute bit to that entry, write the marker, promote as §9.12 does
<same as §9.12 from here>
```

Two differences are load-bearing:

1. **The marker's `hash` is the artifact's digest**, as for every other download —
   not §9.12's digest over a copied payload. Nothing compares contents here: a
   complete marker for that version is what says the work is done, which makes a
   second run cost one metadata request and no transfer.
2. **Nothing downloaded is rewritten.** The shims link the *published* CLI entry;
   regenerating it from the running version's source would put an old entry in
   front of a new bundle. The only permitted edit is §10.2's shebang pin, under
   the condition that already governs it.
3. **It never resolves backwards.** `JUP_MINIMUM_RELEASE_AGE` is not applied
   here — `install.sh` does not apply it either, and its gated selector is the
   newest *eligible* release rather than a cap on the running one, so a cooldown
   outliving a release would turn an upgrade into a downgrade. Independently of
   that, a `latest` below the running version (a rolled-back tag, a lagging
   mirror) is reported and nothing is installed: the equal case still reinstalls,
   which is what makes the command a repair.

The command is spelled in full, and only in full. The short `upgrade` was too
close to `up`, which writes the project's pin, and the word is reserved for a
project-level command; `jup upgrade` is an unknown command (§12.1).

## 9.14 Output streams

| Content | Stream |
|---|---|
| `Adding …`, `Installing …`, `Updated <path> …` from a management command | stdout |
| `--json` output, `info`, `cache list` | stdout |
| Management-mode `Usage Error: …` and its usage block | **stdout** |
| Validation warnings, advisories, the download notice, Yarn Switch notices | stderr |
| Auto-pin's notice and its `Updated …` line (proxy mode) | stderr |
| Proxy-mode `UsageError` | stderr |
| Everything the tool itself prints | passthrough, unmodified |

Never wrap, prefix, colourise or buffer the tool's own output: `jup yarn
--version` prints exactly `1.22.4\n` and nothing else.

### Colour

jup's own lines may be coloured under three constraints:

* **The text is unchanged.** Colour wraps characters a message already contains;
  an escape sequence may not add, drop or reorder one. What is styled is
  decoration: the leading `⚠`, its `│` continuation gutter, the download
  notice's `↓`, the `Usage Error:` label, and — in `--help` — the
  headings, the program name and command word, a trailing description, every
  flag, and every environment-variable name in the prose.
* **Decided per stream, per write**, and only when that stream is a terminal
  reporting colour support. A pipe, a redirect, `NO_COLOR` or `TERM=dumb` must
  produce the bytes an uncoloured implementation would; `FORCE_COLOR` overrides
  in the other direction.
* **An AI coding agent is not a person at a terminal.** Agents commonly capture
  streams through a pty, so escapes land verbatim in a transcript with no use for
  them; when the environment announces one (§11.4), colour is suppressed.
  `FORCE_COLOR` still wins — an explicit ask beats a read of the environment.

A run with colour off is byte-identical to one from an implementation with no
colour at all, which is what lets §13 assert exact output.

The agent-detection list is a vendored copy of someone else's table and a moving
target. It buys a nicer transcript and costs recurring maintenance; if it ever
starts producing surprises, dropping back to `NO_COLOR`/`FORCE_COLOR`/TTY is a
reasonable retreat.

## 9.15 `install [...args]`

Runs the project package manager's own install command — §09.5's handover
without the pin. It writes nothing: not the manifest, not `jup.lock`, not
`lastKnownGood.json`, not the memo.

```
descriptor := the project's spec (§09.1, no patterns)
    NoProject / NoSpec → §12.10's two project errors
locator    := the recorded resolution or memo, else resolve(descriptor)  # §09.2
install
argv       := commands.use ++ args                                       # §09.5
```

Resolution is §09.2's, not §09.5's: the committed resolution and the memo are
read first and the spec is not re-resolved, so a warm pinned project reaches the
package manager with no request of any kind, and `jup install` and `jup pnpm
install` cannot disagree about which version a range currently means.

Everything after the command word is forwarded verbatim after `commands.use`, so
`jup install --frozen-lockfile` passes the manager's own flag through and jup
claims no flags of its own here — `--here` and the two pin opt-outs are for the
commands that write. There is no banner and no blank line: what the tool prints
is the whole of the output, and its exit code is the command's.

`JUP_MIGRATE_FROM` is **not** set. Nothing migrated: the pin is what it was
before the command ran.

A pin with no band — a custom URL (§04.1 step 1) — declares no `commands.use`,
and is §12.10's `The 'jup install' command isn't supported for <name>@<reference>`.
Every entry in the table declares one, so no table pin can reach it. A runtime
cannot: `packageManager` refuses to name one (§12.2), and this command reads that
field pair alone.

## 9.16 `run [...args]`

§9.15 with `commands.run` in place of `commands.use`: the band's script runner,
which is `pnpm run`, `yarn run`, `bun run`, and `deno task`. Everything else
about it — §09.2's resolution, verbatim forwarding, no banner, no writes, no
`JUP_MIGRATE_FROM`, the tool's own exit code — is §9.15's, from the same code.

```
argv := commands.run ++ args                                  # else §9.15's refusal
```

`jup run build --watch` is `jup pnpm run build --watch`. A bare `jup run` is a
bare `pnpm run`, which is how that manager lists its scripts; jup neither reads
the manifest's `scripts` nor claims a flag of its own, so what a script is, and
what an unknown one prints, stay the package manager's answers.

The refusal is §9.15's with the word the user typed:
`The 'jup run' command isn't supported for <name>@<reference>`. Every table entry
declares `commands.run`, and the field is argv rather than a subcommand name
precisely so deno's `task` can be spelled.

## 9.17 An unrecognised command word

A word §09's dispatch does not know is a **script**, not a mistake: `jup lint` is
`jup run lint`, with the word itself at the front of the forwarded arguments.

Three things keep `Unknown command "<word>"` instead.

* A **flag**. `jup --frobnicate` is a mistyped option, and no package manager's
  script runner would make more sense of it than jup does.
* A **reserved word**. `upgrade` was `self-upgrade`'s short spelling (§9.13) and
  is reserved for a project-level command; a project that happens to have a
  script of that name must not be what settles the question.
* The **`corepack` name** (`RunOptions.corepackCompat`, §9.11). The compatibility
  surface is corepack's: a word corepack never had is an error under corepack's
  name, rather than a run of a script that is not there. `prepare` and `hydrate`
  are words corepack *did* have, and §9.11 answers them here.

The command word reaches §12.1's presenter as itself, so an unrecognised one has
no `USAGE_LINES` entry and the generic `$ jup <command>` is what prints under a
project error. The word is a script name, not a command jup has usage for.

`jup <script>` never shadows §01.2's proxy mode: `parseArgs` classifies argv[0]
first, so a word the table knows as a binary — or any word with an `@` in it —
is a tool invocation and never reaches this switch.

## 9.18 `env`

Shell integration for the runtimes (§02.3), and the feature §10.7's "no shell
hooks" was written before: this command is the explicit opt-in that puts a
runtime's own `bin` directory on `PATH` ahead of the shims, so a warm `node`
costs what a native install costs instead of a trampoline.

It resolves what a run of each runtime from `cwd` would use — §01.3's own
order, steps 3–6, composed from the same primitives the proxy composes them
from — and prints, for `eval`, **one complete `PATH` assignment**:

* The value is computed in jup, not by generated shell code, from the `PATH`
  the invocation inherited: every **absolute** entry inside the install folder
  (§10.2's boundary, spelled directly or through a symlink — for an entry whose
  version is gone, its deepest existing ancestor is resolved) is dropped, and the
  resolved `bin` directories go in front. Relative and empty entries are kept
  as written — they mean something different in every directory and were never
  put there by this command. Evaluating the output again changes nothing.
* It covers every entry that runs files: `node`, and bun, deno and nub, which
  run files as well as installing packages (§02.3's `alsoRuntime`). Each is
  covered **only where jup owns the name**: its shim is enabled (§10.6's
  marker, in §08.7's shim directory), and the line then mirrors the shim,
  global default included; or the project pins it — `devEngines.runtime` or
  `.nvmrc` for `node`, the package-manager fields for the rest. None of them is
  shimmed by default (§10.7), so elsewhere the name belongs to the user's own
  install (nvm's `node`, `~/.bun/bin/bun`), which a global default must not
  shadow; their store entries are still stripped. One walk answers for bun,
  deno and nub, since they read the same fields. `bunx` and `nubx` are not
  files in those entries and keep reaching their shims. Without the shim, a
  pinned version that is not installed has nothing to install it on demand:
  `jup cache install` does.
* Nothing is installed and no project file is written. A pin whose version is
  not in the store prints the strip alone: the shims download on demand.
* The line **never reaches the network**: it resolves as if
  `COREPACK_ENABLE_NETWORK=0` were set, because a hook runs it on every
  directory change and must not wait on a registry. A range the store cannot
  answer could only name a version that is not installed anyway, and a tag is
  left to the shims. A global default due for its §04.6 re-check is left to
  them too, unless the user's own environment already has the network off —
  the one case where the shim would answer with the same stale entry. The
  expired memo does **not** stand in either (§04.4): wherever this command
  cannot agree with what the shims would answer, `PATH` falls back to them.
* A resolution that fails is **not an error**: the strip-only line prints and
  the command exits 0, so a hook cannot break the prompt. A usage error goes
  to **stderr**, unlike every other management command's (§12.1): a shell
  evaluates this stdout, and would run the usage line as a command.
* `--json` prints the resolution itself instead — `{"version":1,"runtimes":
  [{name, reference, binDir, installed}]}`, shape-versioned like `info`'s
  report (§09.9). It may ask the registry, since it is not run from a hook. A
  failed resolution is `reference: null` with the failure's sentence in an
  `error` field. It refuses `--shell` and `--use-on-cd`.
* The hidden `--hook` form is the refresh operation used by cached POSIX shell
  registrations. It emits the ordinary `PATH` line followed by quoted
  assignments containing the candidate filenames, dependency fingerprints and
  kinds, registered settings and their values, the cache scope and entry
  identity, the applied `PATH`, and an absolute seconds-since-epoch
  `valid-until` (`0` means no time limit). Recording nothing is a valid eager
  answer, not an error; this keeps unsupported resolution shapes and unsafe
  environment overrides on today's path. Bash's combined registration omits
  these declarations so Bash 3.2 can still evaluate it; its compatible refresh
  receives the same metadata as zsh. `--json` refuses `--hook` as it does
  `--use-on-cd`.
* `--use-on-cd` appends a block that re-runs the line on every directory
  change. The hook body names this jup by absolute path — §10.2's host runtime
  and the entry's realpath — rather than a bare `jup`, which would start under
  whichever `node` the line just put on `PATH`, possibly one too old to run jup.
  It calls the base command with the flag dropped, so it evaluates one `PATH`
  line and never re-registers. Zsh and Bash 4.2+ also run before each prompt so
  file, environment, `PATH`, store, entry and validity changes cannot hide
  between directory transitions. Zsh's `chpwd` and `precmd` registrations and
  Bash's `PROMPT_COMMAND` entry are idempotent. Before starting JUP, zsh uses
  its builtins and `zsh/stat`, while Bash uses builtins, file reads, globs and
  physical-path checks to compare the recorded evidence. Unseen candidate
  paths force one learning refresh; previously learned parent, child and
  sibling paths may then share a cache. Discovery records the selected project,
  every searched directory, and the ancestor covering both. An env-file boundary
  is not a manifest-search boundary. Selected manifests remain dependencies,
  and env-file-supplied settings are checked through their file, without
  weakening ambient environment precedence. A live resolution memo records
  its path and exact expiry from the same read that selected it; an expired
  memo never freezes a cached answer.
  Unprovable evidence, an unavailable
  module, a changed `PATH`, and refresh failures stay eager. Bash records the
  input and output fingerprints across a refresh, reusing a baseline only
  within one dependency set and project root. Bash compares file contents by
  framing every NUL-delimited chunk with its byte length and delimiter, followed
  by a distinct EOF frame; NUL itself is never stored in a shell variable. Empty,
  text-only and binary files therefore have exact, mutually distinct evidence.
  A failed, empty or malformed refresh leaves the caller's prior status and `PATH` intact. Bash before 4.2
  retains its eager resolver and directory-only guard: each directory
  transition runs JUP, while repeated prompts in that directory return early
  without attempting the modern declarations. Fish and PowerShell keep their
  existing registrations: function redefinition is used on fish's
  `--on-variable PWD`, and a sentinel-guarded `prompt` wrapper on powershell
  is gated on the location having moved.
* `--shell` selects the dialect: `bash`, `zsh`, `fish` or `powershell`. Absent,
  `SHELL`'s basename infers it (§11.5) — `sh`, `dash`, `ksh`, `mksh` and `ash`
  answer `bash` for the line, but refuse `--use-on-cd`, whose block needs bash's
  `[[` and `PROMPT_COMMAND` — and on Windows `PSModulePath` answers `powershell`. Any other
  name (`csh`, `nu`, …), or nothing to infer from, is a `UsageError`. On
  Windows only `powershell` is accepted, whether named or inferred: Git Bash
  and Cygwin set `SHELL` there but split `PATH` on `:` and spell drives `/c/`,
  so the host's `;`-joined value would leave them nothing to run. Every
  dialect joins with the host's `PATH` separator, and quotes for its own
  escapes: fish's `\\` and `\'`, and PowerShell's `''`. A PowerShell value
  outside printable ASCII is emitted as base64 of its UTF-8 bytes, decoded in
  the shell: its hook reads jup's output through `[Console]::OutputEncoding`,
  which is the OEM code page on Windows, and would otherwise write a mangled
  `PATH` on every `cd`.
* An empty result prints nothing, because `export PATH=''` would leave the
  shell with nothing to run.

The agreement the whole feature rests on is test-asserted: the `node` this
command puts on `PATH` is the `node` the shim hands over. A custom-URL runtime
pin (§04.1 step 1) is the one reference left unaccelerated — the store has no
marker keyed by the URL, and the shims own fetching what a URL names.
