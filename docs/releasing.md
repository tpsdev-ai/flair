# Releasing Flair

Flair publishes nine workspace packages to npm under `@tpsdev-ai/*`. Releases are
**tokenless** and **staged**: CI authenticates to npm with a short-lived OIDC token
(no `NPM_TOKEN` lives anywhere) and submits each package to npm's **staging** area
**under the `staged` tag** (never straight to `latest`). A maintainer then approves
the staged tarballs on npmjs.com with 2FA. Approval makes the version public, but
**not `latest`** — a credential-less post-publish canary installs that exact version
from the registry and boots it on Linux and macOS. Only a canary PASS prints the
sha256-bound promote commands that move `latest` — one per lockstep package, all
or none; the canary runs on the same definition of "it boots" the rockit ritual
uses (`scripts/ci/check-instance-boot.sh`).

The staging tag is an **immutable property of the staged package** (`npm help stage`):
re-staging the same version under a different tag requires `npm stage reject` first.
There is no "fix the stage in place" — you reject it and re-cut the next patch.

```
 merge release PR ──▶ auto-tag v0.11.0 ──▶ CI stages all packages (tag: staged)
                                                                          │
                                                  maintainer reviews + approves (2FA)
                                                                          ▼
                                            public on npm, NOT latest ──▶ post-publish canary
                                                                          │  installs the exact
                                                                          │  version + boots it
                                                       canary PASS ───────┘
                                                                          │
                                                    paste the emitted promote block
                                                                          ▼
                                                                  latest moves
```

One `vX.Y.Z` tag starts npm staging and the `adk-flair` PyPI workflow.
PyPI requires the matching `packages/adk-flair/pyproject.toml` version and approval
in the `adk-flair-publish` environment. `adk-flair-vX.Y.Z` remains available for
Python-only releases; `workflow_dispatch` remains the manual fallback.

## Cutting a release

### Phase 1 — open the release PR

```bash
./scripts/release.sh 0.11.0
```

This assembles the changelog, bumps the lockstep release packages (listed in
`scripts/release.sh`) to the version, aligns internal deps, refreshes `bun.lock`, builds,
smoke-checks that the built CLI reports the version, and opens a `release: v0.11.0` PR.
The Cursor workspaces (`packages/cursor-flair`
and `packages/cursor-wake-runner`) keep their own versions.
The test gate is CI: it runs on the release PR and again on the merged `main`
commit. Release auto-tag tags after that run succeeds; its nightly recovery
pass can also tag when the only failed check is an allowlisted advisory one.
Review and merge it (CI green + K&S approval) the same as any other PR.

**Nothing about the version is bumped by hand.** The version is declared outside
`package.json` too — `packages/flair-bench/src/version.ts` holds it as a `TOOL_VERSION`
constant — and `release.sh` bumps every such site. It checks them *before* creating the
branch, so an out-of-sync tree aborts while nothing has been touched, and again after the
bump so a missed site can't be committed. The same check runs in CI
(`node scripts/check-version-sync.mjs`) and fails on any file outside the known set that
declares the release version, so a new version-bearing file is caught on the PR that adds
it. If you ever find yourself editing a version constant by hand during a release, that is
a bug in the script — add the file to `SOURCE_VERSION_FILES` in
`scripts/check-version-sync.mjs` and to the `git add` list in `scripts/release.sh`.

**The changelog is assembled, not hand-promoted.** Entries land during development as one
file per change under `.changelog/unreleased/` (flair#835 — a shared `[Unreleased]` block
conflicted on every concurrent PR, and resolving a conflict dismisses approvals). The
release script invokes `bash scripts/release-promote-changelog.sh "$VERSION"`, which
passes `--with-dependencies` to `changelog-fragments.mjs promote` and forwards any
`--allow-no-release-tag` argument.
The `### Dependencies` section lists `feat`/`fix` commits since the tag selected by
`git describe` whose recorded author name matches `renovate[bot]` and whose changed
Git basenames are all `package.json`, `bun.lock`, `bun.lockb`, `package-lock.json`, or
`npm-shrinkwrap.json`.
Pass `--allow-no-release-tag` to `release.sh` to permit release PR preparation when
there is no `v*` tag.
Promotion refuses when there are neither fragments nor eligible dependency commits,
or when `## [Unreleased]` contains hand-written entries it would overwrite.
Preview fragments with `node scripts/changelog-fragments.mjs render`.

### Phase 2 — tag the release

After a release PR merges to `main`, [Release auto-tag](../.github/workflows/release-auto-tag.yml)
normally creates its tag after a successful push CI run on `main`, subject to the release checks.
If an allowlisted advisory job fails that CI run, the immediate path is skipped and
nightly recovery makes the tag instead. It runs at **04:23 UTC daily**, so expect up
to **24 hours plus run time**. It uses completed CI runs regardless of their overall
conclusion and tolerates only exact names in [the advisory allowlist](../.github/release-auto-tag-advisories.json).
All other release conditions must pass, and it targets the version still declared
on `main`, so a newer version supersedes a missed release.

If Release auto-tag refused, resolve what it reports; do not tag by hand. If it did not
run, a repository admin tags by hand (a ruleset restricts creating `v*` tags) once the
checks it applies pass. The first command must print nothing:

```bash
git ls-remote --tags origin v0.11.0
git checkout main && git pull
git tag v0.11.0 && git push origin v0.11.0
```

> When the release commit's tree carries
> `packages/adk-flair/pyproject.toml` whose `[project].version` equals the version
> being tagged, the auto-tagger ALSO creates `adk-flair-v<version>` from the same
> commit. PyPI runs serialize per version, upload missing artifacts after the guards pass,
> and verify both filenames and SHA256 digests; lookup errors fail the run.
>
> The project version is read with Python's `tomllib` — the SAME reader
> `.github/workflows/adk-flair-publish.yml` decides with — by handing the file to
> `python3` on stdin, in isolated mode (`-I`: no working-directory module can
> shadow the standard library) with an environment of `PATH` only, so no token
> reaches the interpreter ((r9e)). It fails CLOSED: a TOML parse error, a `python3` without
> `tomllib` (older than 3.11), or a `[project]` that is not a table is
> `unsupported`, and the tagger refuses `adk-pyproject-unsupported` naming the
> reason ((s), (v)); a `dynamic = [ … "version" … ]` or a missing
> `[project].version` is NONE and refuses `adk-version-mismatch` ((t)); a
> `[project].version` that differs from the version being tagged refuses
> `adk-version-mismatch` BEFORE either tag is written ((p), (q), (g)) — a
> `version =` line inside a multi-line string or array is never read as the
> project version. With NO `packages/adk-flair/pyproject.toml` the
> tagger's adk step is skipped ((b)), but `scripts/check-version-sync.mjs` lists the
> pyproject as a source file and refuses when it is missing, so today such a release
> refuses at `version-sync`. Removing the Python package from the repo means removing
> it, in the same change, from the checker's source list and from the paths
> `scripts/release.sh` stages for the release commit; a release is then tagged `v`
> alone. An
> `adk-flair-v<version>` already at another commit refuses
> `adk-tag-exists-elsewhere` before the `v` tag is written ((d)); a second POST
> rejected for lack of permission refuses `adk-ref-write-rejected`, and the text
> reports what THIS run read back for BOTH refs and the next step ((e)): for a 403
> the text names the App's bypass-actor setting on the `adk-flair-v*` ruleset as the
> first thing to check (the usual cause; the code sees only the status), then a
> re-run; for any other status, a re-run ((r9a)). A read of the adk ref that FAILS
> (the API answers neither found nor not found) refuses `adk-ref-unreadable` instead
> of throwing: before any tag is written at the pre-check and on a same-commit re-run
> ((r9b), (r9f), (r9g)), and with the `v` tag in place at the re-read and the
> read-back ((r9c), (r9d)). After a REJECTED adk POST the refusal stays
> `adk-ref-write-rejected`, and the text reports the adk read-back as
> `not read: <reason>`; when the adk read-back cannot be resolved, the text reports its raw
> ref type and SHA (or `not found`), so it names BOTH refs' read-back values on every
> branch. The post-POST read-back has THREE refusals, each reporting only
> what this run observed: the adk ref did not read back at all (MISSING, (i2)); it
> read back but could not be resolved to a commit (UNRESOLVED, (i3)); or it
> resolves elsewhere (ELSEWHERE, (i)). None states what a future run will do. The
> membership+read of the pyproject is ONE function (`readAdkPyproject`): a
> `git ls-tree` that does not answer exactly "absent" or "the path" (non-zero exit,
> spawn error, timeout, unexpected output) or a failed `git show` refuses
> `adk-pyproject-unreadable` — before any POST, on BOTH the decide and write paths
> ((r1)-(r4)); no stderr substring decides anything.
>
> The writer (`scripts/check-version-sync.mjs --write`) precomputes the two
> `SOURCE_VERSION_FILES` edits — `packages/flair-bench/src/version.ts` and
> `packages/adk-flair/pyproject.toml` — verifies the pyproject edit with `tomllib`
> (refused unless only `project.version` changed) and the flair-bench edit with its
> own declaration check (exactly one `TOOL_VERSION = "…"` match), writes NOTHING if
> either fails, and leaves the `package.json` bumps to `release.sh` ((w), (x2), (m),
> (h), all-or-nothing).
>
> Re-run states (`decide`): with the `v` tag already at `<sha>` and the adk tag
> absent, the run is a TAG with the `v` step marked SKIP ((n)); with BOTH tags at
> `<sha>` it is a SKIP, so no write job starts on later runs ((o)). Once `v` is
> known to sit at the sha, EVERY later refusal carries `v_verdict=SKIP`, so the
> refusal issue never prints `v: REFUSE` for an existing ref — fed from `decide`'s
> outputs when `write` was skipped — and that is asserted on the RENDERED issue
> line, not the wiring (`test/unit/release-auto-tag-workflow.test.ts`). The App
> must be listed as a bypass actor on the `adk-flair-v*` tag ruleset (id 24044018)
> for that second POST to be allowed. Each guarantee names its test:
> `test/unit/release-auto-tag.test.ts` and
> `test/unit/release-auto-tag-workflow.test.ts`.

The tag push triggers the [`release-publish`](../.github/workflows/release-publish.yml)
workflow, which:

1. Resolves the version from the tag and validates it as semver.
2. Verifies the tagged commit is an ancestor of `main` (a tag can't ship un-merged code).
3. Verifies every lockstep package's `package.json` is at that version.
4. Builds every package.
5. Runs `npm stage publish` for each lockstep package in dependency order
   (flair-client first). Any lockstep package
   failing to stage fails the release.

It authenticates via OIDC — no secrets, and it does **not** create or move any tag (the
tag is the trigger). Watch the run; when it's green, the packages are staged
but **not yet live**.

In parallel — and **independent of the npm staging approval** — a `github-release` job
auto-cuts a [GitHub release](https://github.com/tpsdev-ai/flair/releases) for the tag.
Release notes are a **lede + links** rendering of the matching `## [X.Y.Z]` section
(`scripts/changelog-release-notes.mjs`): each entry keeps its bold lede, up to three
issue links, and any `> **Heads-up:**` operator lines. The deep record stays in
`CHANGELOG.md` and is linked from the footer at that tag. <!-- docs-freshness-allow: the repository's changelog, not a package file --> It is idempotent: re-running
the workflow or re-pushing the tag updates the existing release rather than failing.
The GitHub release documents the tagged commit immediately; it does not wait on the
npm 2FA gate. If the CHANGELOG has no section for the version, this job fails loudly
rather than cutting an empty release — which is why phase 1's fragment assembly
refuses to produce an empty section rather than letting the failure surface here,
after the tag is already pushed.

> `workflow_dispatch` with a `version` input remains as a manual fallback (needs
> `Actions: write`), but the tag push is the normal path.

### Phase 3 — approve the staged packages

Go to **[npmjs.com → tpsdev-ai → Staged Packages](https://www.npmjs.com/settings/tpsdev-ai/staging)**,
review each staged tarball, and approve with 2FA. Or from a machine logged into npm:

```bash
npm stage list            # show staged packages + their stage-ids
npm stage view <stage-id> # inspect one
npm stage approve <stage-id>   # 2FA prompt; package is made public under `staged`
```

The lockstep set is nine today (`node scripts/ci/lockstep-packages.mjs` prints the
list), so that many approvals (the web UI lists them on one page). Approve in dependency
order if installing immediately — flair-client before its dependents — though staging
does not itself resolve dependencies.

Approval makes each version **public but not `latest`**: a user who runs the bare
`npm install -g @tpsdev-ai/flair` still gets the previous `latest` until the promote
step below. That window is what the canary uses.

The staging tag is immutable — if a staged package is wrong, **reject** it
(`npm stage reject <stage-id>` on npmjs.com) and cut the next patch. The same version
cannot be re-staged under a different tag.

### Phase 4 — run the post-publish canary

The moment the staged packages are approved, dispatch the
[`post-publish canary`](../.github/workflows/canary.yml) (Actions → "Post-publish canary
— install + boot a published version") with three inputs:

| Input | Value |
| ----- | ----- |
| `version` | the version just approved, exact (e.g. `vX.Y.Z` without the `v`) |
| `expected_sha256` | the published tarball's sha256 (64 hex). The canary computes it from the registry with `node scripts/ci/registry-tarball-sha256.mjs <ver>`. |
| `package_set_digest` | the certified package-set digest (64 lowercase hex), printed as `package-set-digest=<digest>` in the log of the release run's "Pack publishable packages and write the release manifest" step. It can also be recomputed from that step's lines (`<name>@<version>  <sha256>  <basename>`) by feeding `<name>=<sha256>` lines to `node scripts/ci/package-set-digest.mjs --version <ver>`. The canary re-derives the digest from the tarballs it verified and refuses a mismatch before any verdict. |

For example, after all staged packages are public: `gh workflow run canary.yml --ref main -f 'version=<ver>' -f 'expected_sha256=<flair-tarball-sha256>' -f 'package_set_digest=<package-set-digest>'`.

The canary runs on clean `ubuntu-latest` and `macos-latest` runners and is
**credential-less**: it installs `@tpsdev-ai/flair@<ver>` by exact version from the
public registry, downloads the published tarball and verifies its sha256 equals
`expected_sha256` (npm exposes no sha256 directly — `dist.shasum` is a SHA-1), runs
the four install-tree assertions (`scripts/check-global-install-lockfile.mjs
--registry-version`), and boots the installed instance
(`scripts/ci/check-instance-boot.sh`: init with a 0600 pass file → adopt → `/Health`
from the supervised process → `flair doctor` → descriptors → clean stop).

It then installs the published `@tpsdev-ai/flair-mcp@<ver>` and
`@tpsdev-ai/flair-client@<ver>` (exact version, never a dist-tag) into a throwaway
prefix, writes the documented host config (`npx -y @tpsdev-ai/flair-mcp@<ver>`),
and drives a real `memory_store` → `memory_get` tool-call against the canary-booted
instance (`scripts/ci/check-plugin-canary.mjs`). That is the path a host actually
runs — not an in-process import of this checkout. A missing registry package, a
host that never comes up, or any other unmeasurable result is a FAIL, not a skip.

Nothing about the canary is optional. There is no `continue-on-error`, and an
unmeasurable run (registry lag, runner outage) is a FAIL, not a skip — a check that did
not run must not read as a pass.

### Phase 5 — promote `latest` (or deprecate)

The promote is **lockstep**: every package the release staged moves together, or
none does. `flair` at `latest` 0.55.1 while `flair-client` / `flair-mcp` / the
plugins sit at 0.54.2 is exactly the mismatch `flair#1383` detects at runtime —
and 0.55.1's promote had to be assembled by hand, line by line, for this reason.

- **On PASS**, the canary emits the complete, sha256-bound promote block as ONE
  snippet to paste once, from a repo checkout on a machine logged into npm. It
  runs in two phases: it verifies EVERY package's published-tarball sha256 first
  (so a registry hiccup mid-paste touches no tag), then runs the `npm dist-tag
  add` lines — `@tpsdev-ai/flair` LAST, so a partial paste never leaves the CLI
  ahead of its client library — then the skew check. Under 2FA each `dist-tag add`
  may prompt for an OTP separately, so capture one code and pass it to all of them
  with `--otp`:

  ```bash
  set -e
  OTP=123456   # fresh from your authenticator; valid for a short window

  # 1. Preflight — every published tarball must hash to its recorded sha256.
  test "$(node scripts/ci/registry-tarball-sha256.mjs <ver> @tpsdev-ai/flair-client)" = "<sha>"
  test "$(node scripts/ci/registry-tarball-sha256.mjs <ver> @tpsdev-ai/flair-mcp)"    = "<sha>"
  # … one line per lockstep package; @tpsdev-ai/flair last …
  test "$(node scripts/ci/registry-tarball-sha256.mjs <ver> @tpsdev-ai/flair)"        = "<sha>"

  # 2. Promote every lockstep package (`@tpsdev-ai/flair` LAST).
  npm dist-tag add @tpsdev-ai/flair-client@<ver> latest --otp "$OTP"
  npm dist-tag add @tpsdev-ai/flair-mcp@<ver> latest --otp "$OTP"
  # … one line per lockstep package …
  npm dist-tag add @tpsdev-ai/flair@<ver> latest --otp "$OTP"

  # 3. Confirm the set converged.
  node scripts/ci/registry-latest-skew.mjs <ver>
  ```

  The preflight `test` guards integrity: a stale PASS, a re-cut version, or a
  paste from a failed run aborts before `latest` moves. Paste **all** of the block
  or **none** — a partial paste is the skew this phase exists to prevent.

  The block runs under bash; `scripts/ci/canary-verdict.sh` is bash **3.2**-safe,
  so stock macOS `/bin/bash` runs it (and the emitted block) locally — no newer
  bash required. Anything older than 3.2 fails fast with a clear message.
- **Confirm the set converged** — the last step, after pasting:

  ```bash
  node scripts/ci/registry-latest-skew.mjs <ver>
  ```

  It reads `dist-tags.latest` for every lockstep package and exits non-zero
  naming any that disagree (or that differ from `<ver>`). The canary runs the same
  check BEFORE the verdict, so a pre-existing skew is visible there too.

  The promote block runs this check itself, in its wait mode (`--await 120`, with
  each package's previous `latest`): it reads every `latest` from the registry's
  dist-tags endpoint, re-reads a package that is not yet at `<ver>` until it is or
  the wait ends, and exits 3 if every such package still reads its previous
  `latest` at the end. On exit 3, re-run the command the block prints before
  restoring anything. A run without `--await` reads the package document, which
  the public registry serves from its CDN and which can still show the previous
  `latest` for a short time after a move.
- **On FAIL**, the version stays public but unpromoted. The canary emits one
  `npm deprecate` line per package; run them, then re-cut the next patch. A
  version is never refreshed in place.

## One-time setup

These are configured once and reused for every release.

### npm trusted publisher (per package)

For **each** lockstep package (nine today; `node scripts/ci/lockstep-packages.mjs`
prints the list), on npmjs.com → the package → **Settings → Trusted
Publisher → Add**:

| Field           | Value                       |
| --------------- | --------------------------- |
| Provider        | GitHub Actions              |
| Organization    | `tpsdev-ai`                 |
| Repository      | `flair`                     |
| Workflow        | `release-publish.yml`       |
| Environment     | `release`                   |
| Allowed actions | **`npm stage publish` only** |

Leave `npm publish` **unchecked** under allowed actions. This structurally prevents the
CI/OIDC identity from publishing anything live directly — the only path to live is the
human 2FA approval of a staged package.

Lockstep packages: the list `node scripts/ci/lockstep-packages.mjs` prints (root +
`packages/*` that are not `private`). `flair-tool-descriptors` is private and never
published; since flair#1683 it is a
> **build-time source**: `scripts/vendor-tool-descriptors.mjs` copies it into each
> consumer's own tree at prebuild (`resources/tool-descriptors/` for `flair`,
> `packages/flair-mcp/src/tool-descriptors/` for `flair-mcp`) and the consumers
> import it by relative path. Nothing declares or bundles it as a dependency —
> 0.54.1's `bundleDependencies` broke fresh global installs (flair#1681 → #1683).

### `flair-bench` bootstrap (one-time, done)

`flair-bench` (added 2026-07-12, flair#702) was wired into the version-bump/tag flow
(`scripts/release.sh`, `release-publish.yml`'s version-check) alongside the other 7 before
it existed on npm at all. That is a chicken-and-egg: `npm stage publish` categorically
requires the package to already exist on the registry (`npm help stage`: "Package must
exist"), and a Trusted Publisher can only be registered for a package that already exists.
So the workflow gave it a dedicated "Stage-publish flair-bench" step marked
`continue-on-error: true`, letting the expected failure pass without blocking the other 7,
and an npm org owner broke the cycle once:

1. One normal (non-staged) `npm publish --access public` from a machine logged into npm
   with 2FA, to create the package on the registry. Any valid semver works — the next
   lockstep release bumps it to match the other 7 automatically.
2. Add its Trusted Publisher using the same table as the other packages above.

Both are done, and the step staged `@tpsdev-ai/flair-bench` successfully at v0.30.0, so
`continue-on-error` has been **removed**: a flair-bench staging failure now fails the
release like any other package's.

> Why it mattered to go back and remove it: `continue-on-error: true` makes a step report
> `conclusion: success` even when it failed. While it was set, a green run was not evidence
> that flair-bench had staged — the only way to know was to read the raw log. A justified
> exception outlives the condition that justified it unless someone returns for it.

### GitHub `release` environment

A repository environment named `release` scopes the OIDC trust. It has **no required
reviewers** — the human gate is the npm staging approval, not a GitHub deployment
review. Because the release is triggered by a tag push, its deployment policy must allow
**`v*` tags** (Settings → Environments → `release` → Deployment branches and tags →
Selected branches and tags → add tag rule `v*`).

### GitHub `adk-flair-publish` environment

Repository admin: add the tag rule `v*` under Settings → Environments →
`adk-flair-publish` → Deployment branches and tags → Selected branches and tags.
Keep `adk-flair-v*` and the required reviewer. No tag-creation ruleset change is needed.

### Required status checks (ruleset)

Add **`First-publish preflight`** to the main branch ruleset's required status
checks (repo settings → Rules → main). This is a repo-settings act, not a code
change: until it is listed, the release-PR job is **advisory only** and a red
first-publish preflight can be merged past. The tag-triggered
`release-publish.yml` also runs the same check before staging, so a hazard is
still stopped on the normal release path either way.

### Approver 2FA

The maintainer who approves staged packages must have 2FA enabled on their npm account.

## If something goes wrong

- **A staged package looks wrong** — reject it on npmjs.com instead of approving; it
  never goes live. Fix forward on `main` and cut a new patch version.
- **Re-run the stage for the same version** — you cannot. The `staged` tag is an
  immutable property of the staged package, so re-stage requires reject first. Reject
  the staged package(s) on npmjs.com, then cut and tag the next patch version; a
  re-pushed tag re-triggers the workflow for that new version.
- **Break-glass (CI down):** `./scripts/release.sh X.Y.Z --publish` still works from a
  machine logged into npm. Prefer the staged flow; this bypasses the staging gate.

## Requirements

- npm CLI **≥ 11.15.0** (`npm stage`) and **≥ 11.5.1** (OIDC) — the workflow upgrades
  npm itself; local approvers need a recent npm.
- Node **≥ 22.14**.
- Trusted publishing runs on GitHub-hosted runners only (no self-hosted support yet).

## Automated promote — slice 1 (flair#1928)

After the npm approval, a maintainer today pastes the promote block from a
checkout. Slice 1 lands the four pieces the privileged promote job (slice 2) will
stand on; it holds no npm credential (the poll runs on the automatic
`GITHUB_TOKEN` with `actions: write`, `contents: read` and `deployments: read`).

- **The certified digest travels with the release attempt.** The `release-attempt`
  deployment marker carries a `payload` of `package_set_digest`, `manifest_sha256`
  and `version`, taken from the values `stage-publish` re-derived from the artifact
  it staged. It is written BEFORE anything is staged, so a missing or mismatched
  digest refuses the stage (nothing staged).
- **A machine surface for the promote block.** `scripts/ci/canary-verdict.sh
  --emit bash` prints ONLY the executable promote block — byte-identical to the
  text between the fences a human sees (one definition). A FAIL or a non-release
  version has no promote block: `--emit bash` exits 3 with one stderr line.
- **The unprivileged poll.** `release-promote-poll.yml` runs every 10 minutes
  (`schedule` only — there is no manual trigger, because `gh workflow run --ref <branch>` runs that branch's copy of the workflow, and a guard inside the file cannot bind it to main) and holds NO npm credential: no `environment`,
  no repo secret — it runs on the automatic `GITHUB_TOKEN` with `actions: write`,
  `contents: read` and `deployments: read`. It checks out ONLY the default branch
  at the run's own sha (never a tag's tree), and brings exactly what the package
  derivation reads (`scripts/ci`, the root `package.json` and
  `packages/*/package.json`); that derivation FAILS CLOSED — a non-zero exit or an
  empty list is an error exit that names the cause, never a silent "ready". It
  reads every `release-attempt` / `promoted` marker across ALL pages
  (`--paginate`, flattened), and for each pending marker takes the version from the
  MARKER PAYLOAD (never main's `package.json`, which moves on after a release;
  never the ref alone — the ref must equal `v<payload.version>` or the marker is
  refused). It requires EVERY lockstep package `<name>@<version>` to be public and
  to re-derive the certified package-set digest (ALL-form: one missing/odd package
  is NOT READY, exit 0, the package named), and on READY dispatches
  `release-promote.yml --ref v<version>`, gated behind that workflow existing
  (slice 2). Every run is a schedule run of the default branch's copy of the file, so
  `github.sha` is always a main sha. **The poll's outputs are
  never an input to what gets promoted** — the privileged job re-derives everything
  it acts on. (`test/unit/release-promote-poll-workflow.test.ts`.)
- **Trust-root ownership.** `.github/CODEOWNERS` puts `/scripts/ci/canary-verdict.sh`,
  `/scripts/ci/package-set-digest.mjs`, `/scripts/ci/registry-tarball-sha256.mjs`,
  `/scripts/ci/registry-latest-skew.mjs`, `/scripts/ci/lockstep-packages.mjs`,
  `/.github/workflows/canary.yml` and `/.github/workflows/release-promote*.yml`
  under the trust root (`@heskew`); the test resolves EFFECTIVE ownership (last
  matching rule wins) for each protected path.
  (`test/unit/release-auto-tag-workflow.test.ts`.)

Not in this slice: the privileged `release-promote.yml`, the `release-promote`
environment, `NPM_TOKEN`, the machinery-recency guard, and the refusal issue with
restore lines — all slice 2.
