# 04 — Version Resolution

Input: a `Spec {name, range}` (§03). Output: a `ResolvedSpec {name, reference}`
or `null` ("no release matches").

The proxy path consults, in order: the recorded `jup.lock`, the package
manager's own committed lockfile, an unexpired memo, the store, and only then
the registry (§4.4). Everything below describes the
resolver those first three steps skip.

## 4.1 The algorithm

`resolveSpec(spec, {allowTags, useCache})`:

```
1. range parses as a URL:
     known name and JUP_ENABLE_UNSAFE_CUSTOM_URLS != 1 → UsageError "Illegal use of URL …"
     → ResolvedSpec {name, reference: range}     # passes through untouched
2. no table entry for name → UsageError "This package manager (<name>) isn't supported…"
3. range is neither an exact version nor a valid range → it is a TAG:
     !allowTags                → UsageError "Packages managers can't be referenced via tags…"
     definition.tags has it    → substitute, NO request, no age cap
     else                      → fetch dist-tags from the LAST band's registry
                                  unknown tag → UsageError "Tag not found (<tag>)"
                                  cap the target to JUP_MINIMUM_RELEASE_AGE
4. useCache → probe the store; a hit returns immediately
5. range is exact → ResolvedSpec {name, reference: range}, unverified
6. query every band in parallel, union the versions satisfying the range under
   §4.2 semantics, drop prereleases unless named or JUP_ENABLE_PRERELEASES=1,
   apply JUP_MINIMUM_RELEASE_AGE, sort descending, take the highest;
   nothing left but the gate held a match back → UsageError "No release of <name>
   matching '<range>' is old enough …"; else null
```

Order matters in ways that are easy to get wrong. Step 4 comes **before** step 5:
for an exact version both return the same reference, so the probe is one `stat`,
and shedding a `+<hash>` suffix on a cache hit is what lets §07.2 re-attach the
marker's own hash instead of demanding a pin-qualified directory. Step 3 resolves
tags against the last band because dist-tags belong to the newest distribution
channel. Step 6 fans out over **every** band because one range may cross package
channels.

Step 5 returns without checking that the version exists, so a typo surfaces later
as a 404 on a tarball URL the user never typed. That 404 is mapped back to
`<name>@<version> does not exist in <registry>. Run 'jup info' …`, or, for a band
declaring `publishedFrom` below which the package was never published, to the
sentence naming the earliest release the user can pin instead. `publishedFrom`
selects a sentence after a 404 and never gates a request.

`useCache: false` is used by `use` and `up`, which must not return the version
already installed.

### Minimum release age

`JUP_MINIMUM_RELEASE_AGE` (hours) filters implicit choices: step 6's candidates
and step 3's dist-tag target, which is the registry choosing on the user's
behalf. An exact pin and a compiled-in tag are exempt — those are the user, or
this table, choosing. So is §09.13's lookup for **jup's own** release: it is not
a table entry, `install.sh` bootstraps the same `latest` ungated, and the gated
selector — the newest eligible release, not a cap on the running one — would
downgrade a machine whose cooldown outlives a release. `self-upgrade` refuses to
resolve below the version running it, gate or no gate.

It changes one request: the candidate list is fetched with `Accept:
application/json` instead of the abbreviated packument, because only the full
document carries `time`. Every other request keeps the abbreviated header. A
version the `time` map does not mention is dropped, and a source that publishes
no dates at all is **refused** rather than silently resolved from — a security
control that reports success without having been applied is worse than one that
stops. Only a band that actually matched something refuses, so a range confined
to another band is unaffected.

A range that only held-back releases satisfy is refused by name, not returned
as `null`: "Failed to successfully resolve" would read as "no such release" on
the day a matching one ships, and a `null` would let §04.4's stale memo answer
for a security control.

Unparseable or negative values are refused, not defaulted. Every other numeric
variable falls back on garbage because a mistyped timeout costs latency; this one
would silently turn the protection off on the machine of someone who believes
they turned it on.

## 4.2 The semver subset

`src/version/semver.ts` is zero-dependency and provides exactly:

| Operation | Used by |
|---|---|
| `parse` | build-suffix extraction, LKG bump, directory naming |
| `isValidVersion` / `isValidRange` | descriptor classification, `devEngines` validation |
| `compare` / `rcompare` / `lt` | picking the highest match, LKG bump guard |
| `major` | `up` |
| `satisfies` | the `devEngines` cross-checks — **strict**, standard semver |
| `satisfiesWithPrereleases` | everywhere else — **lenient** |

Range grammar: `||`, whitespace-joined comparators, `^`, `~`, `>`, `>=`, `<`,
`<=`, `=`, exact versions, `*`, `x`/`X` wildcards, hyphen ranges, and partial
versions with an optional leading `v`.

### `satisfiesWithPrereleases`

Standard semver excludes prereleases from ranges: `2.0.0-rc.0` does not satisfy
`>=1.0.0`. That is wrong here — a user pinning `yarn@4.0.0-rc.1` must still land
in the `>=2.0.0` band.

```
strip the prerelease tag from the version AND from every comparator,
then test normally; false, never a throw, on malformed input
```

This is not semver's `includePrerelease`. Build metadata is ignored throughout,
so `4.1.0+sha512.abc` compares equal to `4.1.0`.

Keep the two distinct. The strict form is used only for the `devEngines`
cross-check on read (§03.3) and the same check on write (§03.7); everywhere else
— band selection, cache probe, lockfile validity, candidate filtering — is
lenient, because the recorded version was itself chosen by the lenient rule.

## 4.3 The store probe

```
opendir(<store>/<name>); ENOENT → null
skip entries beginning with "."          # .DS_Store and friends
skip entries carrying build metadata     # pin-qualified directories, §07.2
keep the highest entry satisfying the range (lenient), ties go to the later entry
```

For an exact range this is a single `stat` rather than a scan. The probe uses
prerelease-tolerant matching, so an installed prerelease satisfying the range is
returned without a request.

A range scan **MUST NOT** answer with a pin-qualified directory (§07.2). Such a
directory is itself valid semver, and semver ignores build metadata, so
`1.22.22+sha512.…` both satisfies a range its bare sibling satisfies and *ties*
with it — leaving directory order to decide which one answers. The winner becomes
`locator.reference`, so the tie would put a digest the user never pinned into the
global defaults (§04.5); for a per-host tool it would also route around §07.6's
refusal to attach a per-host digest, the digest arriving by directory name rather
than from the install. Ranges are answered by bare versions. A pin-qualified
directory is reachable only through the exact-reference path that named it.

## 4.4 Project resolution state: `jup.lock` and the memo

A project spec that is a **range or a dist-tag** has no single answer, and asking
the registry on every run is both slow and non-reproducible. Two files close that
gap. Both are keyed by `<name>@<the range exactly as written>`, both hold
`{version, resolutions}` in the same shape, and both degrade to "no answer" on
anything they cannot read.

| | `<project>/jup.lock` | `<project>/node_modules/.jup/jup.lock` |
|---|---|---|
| Written by | `use --lock`; `use` and `up`, where the file already exists | any proxy run whose answer came from the registry, and the `use`/`up` that found no file |
| Committed | yes | no — it lives in `node_modules` |
| Expiry | never; a committed decision does not rot | 24 h stamp |
| Rank | first | third |

A third file may answer between them, and jup never writes it: the **package
manager's own** lockfile. It is described below.

`<project>` is the directory of the manifest (or version file) the walk selected,
not the cwd.

An **exact version** or a **URL** never touches either file: the pin is already
its own record.

```jsonc
{ "version": 1,
  "resolutions": {
    "pnpm@^11.0.0": { "resolved": "11.24.0", "integrity": "sha512-…" },
    "bun@^1.4":     { "resolved": "1.4.0",
                      "integrity": { "linux-x64": "sha512-…", "darwin-arm64": "sha512-…" } },
    "pnpm@latest":  { "resolved": "11.24.0", "expires": 1767225600000 }
  } }
```

* `integrity` is SRI, as npm spells it. It becomes the locator's build suffix,
  which is what makes it *used* rather than merely stored: §06.1 treats a
  reference-borne hash as an explicit pin and checks the bytes against it.
* For a **per-host** tool it is a map keyed by normalised `<platform>-<arch>`, so
  a Linux CI job and a Mac laptop pin the same *version* by the same recorded
  decision and each still checks the bytes it downloads. A host with no key yet
  resolves the version from the file with no request and verifies through npm's
  signature, then records its own key. Other hosts' keys are carried across a
  rewrite only while the version is unchanged. A **bare** digest found on a
  per-host entry is dropped rather than applied — it cannot be this host's fact.
* `expires` is memo-only, and is believed only inside the window it may claim: an
  entry without one reads as expired, and so does one further out than the TTL
  from now. A `node_modules` restored from an image, or written under a fast
  clock, would otherwise hold a range pinned for as long as its stamp said.

### The package manager's own resolution

pnpm >= 12 reads `devEngines.packageManager` itself. Run on its own it re-execs
into the version its `pnpm-lock.yaml` records and leaves the file alone. Run
under a version manager — which it detects by `COREPACK_ROOT` (§08.7) — it
defers the *choice* and writes whichever version it was handed into that same
committed file:

```yaml
importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: ^12
        version: 12.3.4
```

So under jup that field is a transcript of what jup resolved. Left unread, it is
a *per-host* transcript: the memo is host-local and expires after a day, and the
store probe below answers with whatever version this machine already has
installed, indefinitely. Two machines then commit two versions of one line,
back and forth, and `pnpm install` on a fresh clone is a diff nobody asked for.

Reading it back closes the loop. Every host runs the version the project already
committed, and pnpm rewrites the line it already agrees with — which is no write
at all. It ranks **below `jup.lock`**, which is jup's own committed decision and
stays the last word, and **above the memo**, which is host-local, disposable,
and exactly what drifts.

The gates are the ones `jup.lock` already applies. The entry must be for the
requested tool; it must be recorded against **this range, exactly as written**,
which is the keying rule of `<name>@<range>` above, so editing the manifest
retires the record rather than reinterpreting it; and the version must still
satisfy that range under §4.2's lenient rule. Anything else — a file that is not
there, a shape the reader does not recognise, a `version` that is not one —
reads as "no answer" and costs one resolution.

No digest is taken from the file. What it records there describes the npm
package pnpm installs for *itself*, which is not necessarily the artifact this
table installs for the same version (§02.4's per-host bands). The version stands
and the bytes are still verified through npm's signature (§06.3) — the tier a
lockfile entry with no key for this host already gets.

The read is a bounded probe: the block lives in the **first** YAML document,
which holds only the manager's own resolution, so the first 64 KiB is opened,
read and closed. The project's own `importers` and `packages` are the document
after the `---` and are never looked at. Parsing is four regexes against pnpm's
own fixed-width emitter and not a YAML reader — jup carries no dependencies, and
a shape the patterns do not match degrades like every other read here. Only the
**root** importer (`.`) is read, because that is the one whose directory is the
manifest's.

`JUP_ENABLE_PM_LOCKFILE=0` switches the whole thing off (§11.1), and an exact
pin never reaches it: the pin is already its own record.

The table is closed, like §02's. A package manager gets a reader here only once
it actually keeps such a file; today that is pnpm alone.

### Reading

Recorded file first; the package manager's own record second; an unexpired memo
third. A recorded resolution is checked
against the range it is keyed by (lenient) and skipped if it no longer satisfies
it; a dist-tag key has no range to violate, so a recorded entry for one stands
until a hand edit removes it, and the memo's TTL is what keeps `pnpm@latest`
meaning "recent".

An **expired** memo is still returned to the caller as the answer of last resort.
If the fresh resolution then fails because the registry is unreachable or
degraded — a transport failure, or 408/425/429/5xx — jup runs the stale version
and says so on stderr, naming the memo's path. The stamp is **not** extended, so
the notice repeats until the registry answers again.

That fallback is scoped to availability and nothing else. A disabled network, a
minimum-release-age refusal, 401, 403, 404, and TLS failures all propagate: each
is a statement about the *request*, which an older memo does not make less true,
and failing open there would turn a rotated credential or a security control into
a silent permanent pin.

### Writing

* A proxy run writes the **memo**, and only when the answer came from the
  registry. Re-stamping an unexpired entry churns a file for no new fact;
  re-stamping an expired one that only stood in because the network was down
  would quietly turn an outage into a pin.
* The memo is never created outside an existing `node_modules`: conjuring the
  package manager's own directory — possibly in a repository holding nothing but
  an `.nvmrc` — for a run asked only to print a version is not jup's to do. The
  `.jup` directory inside it is jup's own and is created on demand.
* Creating `jup.lock` is **opt-in**: `--lock` (§09) is what starts the file,
  on `use` and on `up` alike. A project that has never committed one has chosen
  the memo, and a command asked to pin or to move a range forward is not an
  invitation to add a file to the tree unasked; without the flag it records its
  answer in the memo instead, exactly where the proxy run it replaces would have
  put it.
* Where the file **already exists**, `use` and `up` refresh it with no flag: the
  project asked for the record once, and a stale entry beside a moved pin is
  worse than either. Existence is the test, not readability: a file too damaged
  to parse is still the project's, and is refreshed like any other.
* `use <name>@<range>` also retires the replaced key's resolution, flag or no
  flag, so restoring the old pin cannot resurrect a stale answer.
* A write to the **recorded** file then drops the memo for that key, which would
  otherwise answer alone wherever the recorded file is not visible — an
  uncommitted write, a `git stash`, a CI cache that restores `node_modules` but
  not the lockfile — with the version just superseded.
* Serialisation is chosen for `git diff`: two-space indent, sorted keys, sorted
  host maps, trailing newline. An unchanged file is not rewritten, so mtime and
  `git status` stay quiet. Writes are temp-then-rename in the destination's own
  directory, under a dot-prefixed temp name so an orphan does not turn up beside
  the file it failed to become.
* A write failure is swallowed: a read-only checkout must still be able to run,
  and the cost is one extra resolution next time. Emptying the last entry removes
  the file.

`JUP_FROZEN_LOCKFILE=1` refuses creation, refresh **and deletion** — the flag
governs the file, not one syntax of pin, so an exact `use` over a project that
currently declares a range is refused too, because removing that entry is a
write. The refusal happens before anything is resolved or downloaded. It binds a
command only where that command would change the file, so a range pinned into a
project with no `jup.lock` and no `--lock` — which writes none — runs under
the flag: there is nothing to freeze, and refusing there would break every `use`
and `up` in a frozen job over a file that does not exist.

Unknown `version` values, malformed entries, and unreadable files all read as "no
resolutions", entry by entry, so one damaged record cannot poison the others and
a future format bump costs one extra network resolution rather than a broken
checkout.

## 4.5 The last-known-good file

`<home>/lastKnownGood.json`, a flat `{"<name>": "<reference>"}` map: the *global*
default, used when a project has no spec. It lives outside `v1`, so `cache clean`
spares it.

Reading is maximally forgiving — missing, unparseable, or non-object content all
read as `{}`, and an entry whose value is not a string is dropped while the rest
are kept. Only an I/O error other than `ENOENT` propagates.

Writing is `mkdir -p` then a temp-then-rename replacement, skipped entirely when
the value is unchanged. A plain truncating write would let two concurrent
processes interleave into a truncated file; because reads tolerate corruption,
the failure would be silent, and the global default would simply vanish.

### The stamps

`#stamps`, a reserved key **inside** the same file, holding
`{"<name>": <ms>|"pinned"}`: when each default was last taken from the registry,
which is what §4.6's TTL reads.

```jsonc
{ "pnpm": "12.1.0",
  "yarn": "4.18.0+sha512.…",
  "#stamps": { "pnpm": 1767225600000, "yarn": "pinned" } }
```

One file, not two: a reference and its stamp are one fact and land in one
`rename`, so no crash leaves a default whose stamp says otherwise, and there is
no second file to drift, race or clean up.

A reserved **key** rather than a richer **value**, because the file's shape is
`{"<tool>": "<reference>"}` and its readers — this build's, an older build's, a
corepack sharing the `COREPACK_HOME` — look entries up by tool name and never
enumerate. Every one of them already drops a non-string value, so the key is
invisible to all of them, and a default stays readable exactly where it has
always been. Tool names come from the compiled-in table (§02.5), so `#` at the
front makes a collision impossible rather than merely unlikely. A file with no
stamps is written without the key at all.

| Value | Written by | Meaning |
|---|---|---|
| a timestamp | §4.6 step 3 | last taken from the registry; expires one TTL later |
| `"pinned"` | `cache install -g`, `pack` | the user named this version; never expires |
| absent | anything else | due for a re-check |

Reading is as forgiving as the rest of the file: anything unparseable reads as
absent, which costs one request and never a wrong answer. Entries and stamps come
from **one** parse, so a concurrent write cannot pair one version's entries with
another's stamps. §4.8's bump and §02.4's
repair both leave the stamp alone — neither is a `latest` fetch, and a pinned
entry either one advances stays pinned.

## 4.6 Default version selection

Consulted lazily, only when the project has no usable spec. Ahead of every step
below sit two project-scoped checks — whether the project's own lockfile names a
single major ("The format the project's lockfile is written in"), and, for
unpinned `npm`, whether the project pins a Node runtime whose version constrains
`engines.node`. Where either answers, none of the global steps below is reached
and nothing is recorded in `lastKnownGood.json`:

```
0. lastKnownGood has an entry carrying a per-host digest → repair it in place
1. lastKnownGood has an entry and its stamp is fresh → return it    [NO NETWORK]
2. JUP_DEFAULT_TO_LATEST=0 → return the entry, else the compiled-in default
                                                                    [NO NETWORK]
2b. an entry exists and COREPACK_ENABLE_NETWORK=0 → return it       [NO NETWORK]
3. fetch the latest stable version                                  [NETWORK]
   success → record it and stamp it, swallowing any filesystem error
   failure → return the recorded entry; with no entry, the failure is the answer
```

Step 1 is why a machine that has ever run online keeps working offline without a
project spec. Step 0 is §02.4's repair, and it happens *before* the freshness
test so that a stale entry whose refresh fails still falls back to a healed
reference.

### The format the project's lockfile is written in

A project with no spec is not always silent about which major it expects. Where
its package manager keeps a lockfile of its own (§4.4), that file records the
*format* it was written in, and pnpm has changed formats on major boundaries:

| `lockfileVersion` | written by |
| --- | --- |
| `9.0` | pnpm 9, 10, 11 and 12 |
| `6.1` | pnpm 8.6.0 and 8.6.1 only, reverted in 8.6.2 |
| `6.0` | pnpm 8 |
| `5.4` | pnpm 7 |
| `5.3` | pnpm 6 |
| `5.2` | pnpm 5.10 to 5.18 |
| `5.1` | pnpm 3.5 to 5.9 |
| `5` | pnpm 3.0 to 3.4 |

The rows below `9.0` each name one major, and that major becomes step 0's
answer. It is worth the step because running a different one is not benign: a
newer pnpm rewrites the file in its own format and **re-resolves the pins on the
way** — a lockfile holding `semver@7.5.0` under `^7.0.0` comes back holding
whatever that range resolves to today — and an install with `--frozen-lockfile`
refuses outright rather than rewriting anything. Reading the format is what makes
a fresh clone of an old project run the pnpm that project's lockfile is for.

`9.0` is deliberately unmapped. Four current majors write it, and for one
project their output is byte-identical, so the file says nothing beyond ">= 9" —
which is not a statement worth preferring to a recorded default with. An
unrecognised `lockfileVersion`, an unreadable file and a tool that keeps no
lockfile all mean the same "no opinion", and step 1 decides as it always did.

The rank is the lowest of any answer in §4.4 or here, because it is the only one
jup *infers* rather than reads: a declared spec, a `jup.lock` entry, the declared
resolution and the memo all outrank it, and it is consulted only where a project
declared nothing at all. It is skipped for a transparent command (§01.4), for
`COREPACK_ENABLE_PROJECT_SPEC=0`, for `JUP_ENABLE_PM_LOCKFILE=0` — the same
switch that governs §4.4's read of the same file — and for a directory with no
manifest, where a stray lockfile is nobody's statement. A range that resolves to
nothing, or a resolution that fails, also falls through to step 1: this is a
better guess than the global default, never a reason to fail a run.

Nothing is written. The resolved version is *not* recorded in
`lastKnownGood.json`, because what one project's lockfile implies is that
project's business and not this machine's default; §4.8's auto-bump cannot
promote it either, since it only ever advances an existing entry within one
major. The read is one bounded `open`/`read`/`close` of the file's first 4 KiB —
`lockfileVersion` is the first line of the first document, which is the manager
document where pnpm >= 12 writes one — and the mapping table, its parser and this
step live off the warm path entirely (§16).

### The TTL

`JUP_DEFAULT_TTL` (hours, default `24`, `0` disables) is how long a recorded
default stands before step 1 stops answering. A **missing** stamp reads as
expired, as §4.4's memo does with a missing `expires`, and so does one further
out than a whole window from now — a home restored from an image, or written
under a fast clock, would otherwise pin a default for as long as its stamp
claimed. The missing-stamp rule is also the upgrade path: every
`lastKnownGood.json` written before `#stamps` existed is re-checked once.

Unlike `JUP_MINIMUM_RELEASE_AGE`, an unparseable or negative value falls back to
the default rather than being refused. §4.1's rule applies because this is not a
supply-chain control: a mistyped TTL costs one request a day, and cannot turn a
protection off.

An expired entry is **re-checked, never discarded**. Steps 2 and 2b return it
rather than the compiled-in default, and a failed step 3 returns it whatever the
failure was — a wider fallback than §4.4's availability-only rule, because until
the TTL existed this path made no request at all, and a rotated token or a
proxy that 403s must not start failing runs that worked yesterday. The stamp is
not advanced, so the next run asks again. `DEBUG=jup` names what went wrong.

`cache install -g` and `pack` write `"pinned"` instead of a timestamp: they record a
version the user named, and a TTL is a statement about derived state. §4.8's
bump can still advance such an entry, within its major, and it stays pinned.

`fetchLatestStableVersion` by registry type:

* **npm** — `GET {registry}/{package}/latest`, verify the signature over that
  version's metadata unless verification is disabled, then return a hash-bearing
  reference from `dist.integrity` (or `dist.shasum` on a legacy registry). When
  unpinned `npm` runs in a project that pins a Node runtime (`devEngines.runtime`
  or `.nvmrc`, resolved via §4.4's order), jup instead reads the npm packument
  and selects the highest eligible release whose `engines.node` accepts that
  Node version. That lookup applies with or without `JUP_DEFAULT_TO_LATEST=0`,
  is skipped for transparent commands and `COREPACK_ENABLE_PROJECT_SPEC=0`, and
  neither reads nor writes `lastKnownGood.json`.
* **npm, per-host entry** — the same request, returning the **bare version**.
  `fetchLatestFrom` names the *launcher* package, so everything in its `dist`
  describes a tarball that is never downloaded; pinning it would compare a
  launcher's digest against the artifact's bytes. The artifact's own signature is
  verified at download time instead. The recorded last-known-good is therefore
  bare for such an entry.
* **url** — `GET spec.url` and return `data[fields.tags].stable`. No hash.

An entry's `fetchLatestFrom` **MUST** name the same package as the band that
covers its compiled-in `default` (§02.5). The two are one decision seen from
either end: this step asks a package what its newest stable release is, and
whichever band that answer lands in downloads it. An entry whose halves name
different packages resolves against one release line and runs another — the
compiled-in default becomes unreachable, and a machine with nothing recorded
silently defaults to a different major from the one a transparent command
(below) or an offline run would use. `test/unit/config.test.ts` sweeps this.

`JUP_MINIMUM_RELEASE_AGE` applies here as it does to any tag — for a table
entry. The one caller that opts out is §09.13, which asks the same function for
jup's own newest release. With no recorded entry to fall back on, failure in the
npm path is rethrown wrapped in the message naming both escape hatches (§12).

### Transparent-command fallback

When the invocation is transparent (§01.4) and the entry declares
`transparent.default`, that literal is the fallback and `getDefaultVersion` is not
consulted at all — so no TTL, no re-check and no network; the recorded entry is
read and believed however old it is, because §01.4's path is offline by contract
and any ordinary run refreshes the entry it shares. It is a **floor**, applied
major-wise:
a recorded default of `4.0.0` meets a `4.2.0` floor, `3.99.99` does not. This
preserves the user's major without forcing minor upgrades.

## 4.7 CLI version override

`jup yarn@4.1.0 install` replaces the descriptor's range verbatim after
reconciliation, and relaxes `requireVersion` on the project spec parse. The name
check still applies, and an override never writes to `jup.lock`: a one-invocation
override must not change the project's recorded resolution.

## 4.8 Last-known-good auto-bump

After a successful install of a supported (non-URL) tool, and unless
`JUP_DEFAULT_TO_LATEST=0`:

```
if an entry exists for this tool
   and major(current) === major(installed)
   and current < installed:
       record the installed reference
```

So installing `yarn@4.9.0` advances a `4.1.0` default; installing `yarn@5.0.0`
does not — major bumps are never automatic. With no existing entry nothing is
written; the entry is created only by §4.6 step 3, by `cache install -g`, or by `pack`.

Note the blast radius: installing a version in project A moves the default that
unrelated unpinned project B will use. That is inherited behaviour, and confining
the write to `cache install -g` would be a defensible change.
