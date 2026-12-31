# Flair supply-chain policy

How we keep Flair's published packages safe from upstream supply-chain attacks. This document describes both our policies and the automation that enforces them.

> **Why this exists.** Mini Shai-Hulud worm attack (Apr 30 2026, Intercom npm + Composer PHP). Sleeper malicious Ruby gems and Go modules (May 1). NuGet typosquats with crypto-wallet stealers (May 6). The window between "package compromised" and "compromise widely flagged" is the entire risk surface, and it's been hours-to-days, not weeks. As Flair adds integration adapters across more ecosystems, our exposure grows; this is the policy + automation that bounds it.

---

## Policies

### 1. Bake-time policy: 7 days minimum for new dep versions

We don't pull in any newly-published dep version for **at least 7 days** after its publish date.

- The most-attacked window is "compromise published, defenders haven't yet noticed." Most malicious packages get flagged by Socket.dev, npm advisory, GitHub security advisory, or human reports within 1-7 days. Our delay puts us behind that detection front.
- pnpm 11 shipped this as a default at 1 day (May 4 2026). We chose 7 as a more conservative posture for a security-adjacent project.
- Workspace-internal `@tpsdev-ai/*` deps are exempt. We publish ourselves; we have direct visibility into our own changes; our 0.8.0 → 0.8.1 patch turnaround was same-day and we want to keep that latitude.

#### 1a. Keep-current allow-list

Some deps are tightly coupled to Flair's runtime correctness — Harper bug fixes and security patches land in `harper`, embedding-pipeline fixes land in `harper-fabric-embeddings`. We accept the bake-time risk and pull these eagerly. Current allow-list:

| Package | Why kept current |
|---------|------------------|
| `harper` | Foundational. Vector-index and HNSW correctness fixes land here; we want them ASAP. High-volume upstream, fast detection if compromised. **Bare name, not `@harperfast/harper`** — the two are permanent lockstep publishes of the same source, and depending on the scoped one made every install materialise both copies (~213 MB), because `@harperfast/oauth` peers on the bare name and npm cannot dedupe across two names. Aligned in flair#870. |
| `harper-fabric-embeddings` | Embedding model loader. Coupled to Harper version. Same trust-and-volume reasoning. |
| `@harperfast/oauth` | Same high-trust upstream owner as `harper`. Used ONLY by the **default-OFF** native-MCP OAuth surface (`FLAIR_MCP_OAUTH`), which dynamically imports it only when the flag is on — it is **not loaded in the shipped default build**, so bake-time exposure is zero until an operator explicitly opts in. Pinned to the exact version whose `withMCPAuth` API the surface was built against; the API surface (not a floating range) is what we depend on. |

Adding to this list is a deliberate decision. The bar:
- The upstream is well-known and high-volume (gets eyeballs fast).
- We have a direct reason to want patches as soon as published (a known bug we're tracking, a security patch we need, or correctness coupling).
- We accept that a freshly-malicious version could land in our build before broader detection.

Document any addition here, in this section, alongside the package name. The doc is the audit trail.

Local runs without `--ci` can add to the default allow-list via `FLAIR_DEP_KEEP_CURRENT="pkg1,pkg2,@scope/pkg3"`.

#### 1b. Dated exemptions for security pins

A security patch can be newer than the bake window, and pinning it is the right move. The gate accepts an explicit, dated exemption in `.github/dep-age-allowlist.json`: one entry per checked `package` and `version` (an exact pin, or the version bun.lock resolves a range to; §2), with a GHSA-formatted id (`ghsa`), `added`, `expires` and a `reason`. Review verifies that the version fixes the advisory.

- An entry exempts an otherwise checked version only while unexpired; `expires` is the first day it no longer applies.
- An **expired** entry fails the gate before any registry request; removing it lets an otherwise checked version be age-checked. Re-read the `reason` before re-dating; removing the entry once the version has aged past the window is the normal outcome.
- A fresh checked version with no matching entry fails; keep-current packages are skipped. A malformed entry also fails.

A per-pin exemption belongs in this allowlist.

### 2. Exact-version pinning for production deps

Some `dependencies` entries are exact-pinned (`harper@5.4.6`, `commander@14.0.3`, `jose@6.2.2`, `semver@7.8.6`, `tweetnacl@1.0.3`), but others are range-spec'd (`harper-fabric-embeddings@^0.5.0`, `js-yaml@^4.3.3`). Overrides include exact versions and ranges (`^`/`~`). The age gate (`scripts/check-dep-ages.mjs`, with the collection and resolution rules in `scripts/lib/check-dep-ages-collect.mjs`) checks npm publish age for non-exempt external entries in `dependencies`, `devDependencies`, `optionalDependencies` and `overrides` — the root package.json and each `packages/<name>/package.json`. An exact pin is checked at its declared version (an exact `npm:` alias at its target's), except in `devDependencies`, where exact pins are not checked. A range is checked at the version bun.lock resolves it to: a dependency range through its workspace's own lock entry (`<workspace>/<name>`) when the lock carries one, else the hoisted entry (`<name>`), and a root range through the hoisted entry, where `<name>` is the declared key, so an `npm:` alias is found under its alias; an override range through the installed copies in its scope — every copy of the package for a top-level rule, and for a nested rule (`overrides["a"]["b"]`) the copies of `b` installed below a copy of `a`, key by key along the rule's path. A range the gate cannot resolve fails the gate: a dependency range with no lock entry, or declared in a manifest the lock's `workspaces` map does not list or (outside the root) lists under another name, a lock entry that installs a different package than the declaration names (an alias's target), an override whose key path carries a version selector (`a@^1`), which the gate does not evaluate, or a nested override below a copy whose dependencies bun.lock does not record; so does a `bun.lock` the gate cannot read, such as a `workspaces` map that is not an object or a workspace entry without a string `name`. The gate reads the root package.json and each `packages/<name>/package.json`; a `bun.lock` workspace outside those fails the gate, as does a missing `bun.lock` when the root package.json declares `workspaces`. An override range with no installed copy in its scope has nothing to check and is named in the output. Workspace-internal dependencies and the keep-current list (`harper`, `harper-fabric-embeddings`, `@harperfast/oauth`), both matched on the package a declaration installs (an `npm:` alias's target, never its key), and checked versions with a matching unexpired exemption in `.github/dep-age-allowlist.json` (§1b) are exempt; the default threshold is seven days. A refused `dependencies`, `devDependencies`, `optionalDependencies` or `overrides` form fails the gate, as does a non-string specifier or a non-object field in the first three. The gate reads `bun.lock` as written. For checked ranged declarations, the gate age-checks the versions selected from `bun.lock`. The same CI job (`test-unit`) then runs `bun install --frozen-lockfile`, which with bun 1.4.5 refuses a `workspaces` array, a workspace entry with no `name`, a missing workspace entry, a wrong workspace `name`, and a lock recording a workspace's range at a version outside that range, reporting "lockfile had changes, but lockfile is frozen" (exit 1); it does not check a recorded peer against its declared range (flair#1936).

- `peerDependencies` may use ranges: they state what the host project must provide. They are still installed, but an exact-pin check of our declaration does not describe what actually gets installed — the consumer resolves them from a range. The bake-time gate does not age-check peer declarations. Our workspace install records the required peers of `langgraph-flair`, `n8n-nodes-flair` and `openclaw-flair` in `bun.lock` like any other dependency (the frozen-lockfile install does not check a recorded peer against its declared range; flair#1936). Most `devDependencies` are exact-pinned for build reproducibility; a few are ranged (`@types/semver@^7.8.0`), and a ranged one is age-checked at its lock resolution like a `dependencies` range. They don't ship in our published tarballs.
- **Flair declares no optional peers today**, and no `optionalDependencies` at the root; `packages/flair-bench/package.json` (line 38) declares some. If either is ever proposed as an install-weight fix, the mechanism has now been measured twice (`@harperfast/oauth` flair#750, `node-llama-cpp` flair#887) and the result is counter-intuitive enough to be worth stating: **only `peerDependencies` + `peerDependenciesMeta.optional` is skipped by a default install** (npm and bun alike). A plain `optionalDependencies` entry *is* still installed by default — "optional" there means "a failed install is non-fatal", not "skipped" — so it buys no install-weight reduction whatsoever. Exact-pinning an optional peer (rather than ranging it) is also legitimate where the consuming code path is version-sensitive, so that an operator who installs a different version gets told the version they have is not the version that was tested.

  Note the corollary, measured during flair#893: an optional peer that is simply *absent* installs silently — npm prints no warning at all — so it cannot be relied on to prompt anyone to install it. Anything a user must install for a feature to work needs to be documented, or detected and reported at runtime.
- `bun.lock` is committed and `bun install --frozen-lockfile` is run in CI (the `test-unit` job's "Install dependencies" step in `.github/workflows/test.yml`, after the bake-time step). That lockfile gate fails on the package.json and bun.lock mismatches bun detects; §2 lists the cases measured with bun 1.4.5, including a recorded version outside its declared range, which it refuses. `scripts/check-workspace-deps.mjs` compares each recognized internal `@tpsdev-ai/*` dependency's literal declared version to the version the target package ships, and accepts `workspace:` declarations (e.g. `workspace:*` at `packages/cursor-wake-runner/package.json`, line 22; skip at `scripts/check-workspace-deps.mjs`, line 59).
- Pin updates happen via deliberate, test-gated PRs — never auto-merged. **Renovate is enabled** (the shared org preset at `.github/renovate-preset.json`, with `.github/renovate.json` holding only flair-specific exceptions) to *propose* these updates on a schedule; `automerge` is off, so every bump flows through the full test suite + K&S review. Renovate uses `rangeStrategy: "replace"` so it preserves declared ranges and shares the keep-current allow-list with `check-dep-ages.mjs`; an exact pin still receives exact-version updates. Vulnerability alerts bypass the Renovate cooldown, so Renovate can propose an advisory fix immediately; the CI age gate can still hold a fresh pinned npm production dependency.

### 3. Internal dep version lockstep

Every `@tpsdev-ai/*` dep declared in any workspace package must match the version that workspace package ships. Enforced by `scripts/check-workspace-deps.mjs` in the test-unit CI job.

- Why: prevents the v0.8.0 bug shape where `openclaw-flair@0.8.0` declared `@tpsdev-ai/flair-client@0.5.0`, shipping a 3-version-old client to consumers of the published tarball.

### 4. Workspace `bun.lock` is the source of truth

Direct `bun.lock` regenerations (e.g. `rm bun.lock && bun install`) are discouraged. They can rewrite git URLs to use ssh-protocol resolution that breaks Docker builds (the libsignal incident on PR #368) and reset other resolution choices.

- Instead: use `bun install` with the existing lockfile, or surgical edits for known bug fixes.
- All lockfile changes are reviewed; any cross-protocol or cross-version churn beyond the stated scope of the PR is a red flag.

### 5. Socket.dev CI job is mandatory

Every PR runs the Socket.dev Supply Chain check. Failure blocks merge. The Socket scan complements the bake-time policy — Socket catches *known* compromises; the 7-day delay catches *not-yet-known* ones.

### 6. Publish surface

Only Nathan publishes to npm (per the existing MFA boundary). Flint preps the release commit + version bump + CHANGELOG; Nathan runs `./scripts/release.sh <ver> --publish` from his laptop.

- The build host is not logged into npm by design.
- A planned post-publish smoke job will add an automated round-trip check after each publish to ensure cross-package resolution works on the actually-published artifacts.

### 7. Dependency audit gate: blocking, with dated exceptions

`bun audit` runs on every PR via the `audit` job and **blocks merge**. Every advisory it reports must either be fixed or appear in `.github/audit-allowlist.json`. There is no third option and no global escape hatch.

This replaced a step that could not fail:

```yaml
run: bun audit || echo "::warning::Audit found vulnerabilities — all in harper transitive deps (unreleased v5 build)"
continue-on-error: true
```

Both mechanisms independently forced a pass (`|| echo` made the shell exit 0, so `continue-on-error` was dead config that never even fired). The justification was accurate the day it was written. It carried **no expiry**, so it outlived its reason — by the time it was removed, "all in harper transitive deps" was false, and a critical advisory was reaching users through a first-party workspace package while the gate reported green.

**The defect was the unexpirable exception, not the exception.** Some advisories genuinely cannot be fixed from this repo. So each one is now enumerated with:

| field | meaning |
|---|---|
| `ghsa` | the published advisory id in full GHSA shape (three hyphen-separated four-character groups) in canonical casing |
| `package`, `severity` | re-verified against `bun audit` on every run; drift fails the gate |
| `class` | `no-patch-published`, `vendor-pinned`, or `remediation-available` |
| `introducedBy` | the dependency edge that pulls it in |
| `version` | the exact version the entry was reviewed at; required on an entry for `npm-install` and on a `vendor-pinned` entry for another consumer install. For those entries, a reported copy at an unlisted version fails the gate. A `vendor-pinned` entry for `npm-install` may list several versions, and each must occur on a reported copy |
| `reason` | why it cannot be fixed here, specifically |
| `added`, `expires` | each must be a real calendar date. Lifetime is `expires − added`; `added` must be on or before its id's first history day: the earliest UTC day of a commit containing it with no prior occurrence in ancestry within the pinned lineage. Ids compare case-insensitively |
| `overCapApproval` | an over-cap entry's approval: `approvedBy`, `reason`, `approvedOn` and `expires`. `approvedBy` records a name; the gate does not verify that name. Approval is reviewed in the PR |
| `removeWhen` | the concrete condition that retires the entry |

An advisory can have several entries (for example one per install source or dependency chain), and one entry may still name several sources; an entry is identified by its `ghsa`, `package`, `sources` and `introducedBy`. At most one entry per advisory and package may name `bun` or the root npm install. When an advisory has several entries, each entry that names another consumer install must have an `introducedBy` chain that resolves to an installed copy there, and each reported copy must be covered by exactly one entry. `vendor-pinned` is refused for `bun`, which the root `overrides` control.

`scripts/audit-gate.mjs` fails the build on: an unlisted advisory, a malformed entry, an entry whose `added` is after today or later than its id's first history day, or a first history day after today for an id in the current entries, an entry whose `expires − added` span exceeds its severity cap (critical 30 days, high 60, moderate/low 180) without a valid over-cap approval, an **expired** entry, a **stale** entry whose advisory no longer appears (or, for an advisory with several entries, an entry that covers no reported location in a source it names), or, when the registry re-check succeeds, a `no-patch-published` entry for which a patched version has since shipped. An entry over its cap passes only with `overCapApproval` carrying all four members, a non-blank name and reason, real calendar dates, `approvedOn` no later than today and before its `expires`, and an entry that does not outlive the approval. The approval itself must not last longer than the severity cap, so it cannot extend an entry past `approvedOn` plus that cap; nothing is parked further than today plus the cap. That bound is on the expiry, not on the `added`-to-`expires` span. An `overCapApproval` on an entry within its cap is still validated, and an invalid one fails the build. `.github/audit-allowlist.json` is the fixed history path, pinned to its creation commit `847c40549c85dd9eb805b20f1790bf6956e8f38c` in the script. A shallow clone, a start outside HEAD's ancestry, a missing path at that start or any descendant in HEAD's ancestry, unreadable history, a non-JSON blob, a blob without an `entries` array, an allowlist naming more than 1,000 advisory ids (the history reader refuses it), or a malformed `policy.maxLifetimeDaysBySeverity` (a missing, non-numeric, non-positive, non-finite or over-ceiling value for one of the four severities, or a key other than those four) fails the run before advisory matching.

The four ceilings are pinned in `scripts/audit-gate.mjs` (`MAX_LIFETIME_DAYS_BY_SEVERITY`); `policy.maxLifetimeDaysBySeverity` may set a lower cap for a severity but cannot raise one. The gate fails when that block omits a severity, names a non-numeric value (a numeric string, `null`, `true` or an array), a non-positive or non-finite number, or a value above the ceiling; a severity outside the four fails closed.

Bun maps a missing or null advisory severity to `unknown`; npm first falls back to the package severity and uses `unknown` only if both are missing or null. A blank string stays blank; a non-null, non-string value selected by these fallbacks makes parsing throw. Both fail closed. `unknown` is not one of the four severities, so it has no lifetime cap: an allowlist entry with severity `unknown` is refused as malformed (`no lifetime cap is configured for severity "unknown"`), and without such an entry the advisory is reported as not allowlisted. Fix it, or wait for the source to classify it.

When an entry expires the build fails and a human re-decides. **That is the mechanism working, not a flaw.** Re-dating an entry without re-reading its reason is how this file rots back into the thing it replaced.

Run it locally with `node scripts/audit-gate.mjs --explain`.

`node scripts/ci/list-harper-bundled.mjs` prints harper's bundled packages and installed versions from `node_modules/harper/node_modules`. Root overrides do not replace those copies in a bun install, and `bun audit` reads only `bun.lock`, where those copies do not appear.

**Standing rule for every check in this repo:** any check that is advisory-only must carry, in a comment at its own definition, what would make it blocking and when that gets re-evaluated. Advisory is a terminating state with a defined promotion event, never a resting place.

---

## Automation

### The shared org preset — `.github/renovate-preset.json` (`.github/renovate.json` holds only flair-specific exceptions)

Renovate opens PRs to propose dependency updates so we don't drift behind upstream indefinitely — but on our terms, not the registry's. The org preset (`.github/renovate-preset.json`) is common to all tpsdev-ai repos; `.github/renovate.json` holds only flair-specific overrides (workspace-internal dep exclusions, keep-current allow-list, no updates of open PRs outside the schedule except for the harper group and for a rebase requested by hand, for example with a checkbox on Renovate's dependency dashboard)

Renovate is configured with `automerge: false`, `rangeStrategy: "replace"` (§2), and `minimumReleaseAge: "7 days"` by default. The explicit ecosystem rules group `minor`, `patch`, `pin`, and `digest` updates per ecosystem (npm/Bun, Python, GitHub Actions, Docker), and the Docker rule also groups `pinDigest` updates; groups inherited from config:recommended may also apply. The majors rule sets `groupName: null`; the later rule assigns CodeQL Action major updates (`github-actions` manager) the group name `github/codeql-action`; otherwise repository-specific rules can group majors. The keep-current allow-list (`harper`, `harper-fabric-embeddings`, `@harperfast/oauth`) mirrors the script's `DEFAULT_KEEP_CURRENT` — keep the two in lockstep when either changes. Vulnerability alerts bypass the cooldown: Renovate can propose an advisory fix immediately. Flair's CI age gate (`check-dep-ages.mjs`) can still block a fresh npm dependency version it checks (an exact pin, or the version bun.lock resolves a range to; §2). The control for the fast-track is not the cooldown: it is `automerge: false` plus the full CI suite (including the bake-time and workspace-deps gates) and a K&S review on every Renovate PR. Docker and GitHub Actions updates with types `minor`, `patch`, `pin`, or `digest` receive the corresponding ecosystem group, and `pinDigest` updates for Dockerfile and compose images join the Docker group. The other explicit rules do not group `pinDigest` updates, so digest pins for workflow container and service images stay ungrouped. The preset is in the CODEOWNERS trust root (`@heskew`): Renovate reads it from the default branch for every repo that extends it, so a change to it takes the same human as a change to the release tagger.

### `scripts/check-workspace-deps.mjs` (already shipped, PR #368)

Fails any PR where a workspace package declares an internal `@tpsdev-ai/*` dep at a version other than what that workspace package ships. Wired into the `test-unit` job.

### `scripts/check-dep-ages.mjs` (this PR)

Fails when a checked external dependency version is younger than the bake-time threshold without a matching unexpired exemption; keep-current packages are skipped, matched on the package a declaration installs (an `npm:` alias's target). Queries the configured registry's `time` map (the npm registry by default). Checks `dependencies`, `devDependencies`, `optionalDependencies` and `overrides` (the root package.json and each `packages/<name>/package.json`; a `bun.lock` workspace outside those fails the gate) — npm and bun install optionalDependencies by default. An exact pin outside `devDependencies` is checked at its declared version; a range at the version bun.lock resolves it to, with an override range checked at the installed copies in its scope (§2). A range the gate cannot resolve fails the gate, and an override range with no installed copy in its scope is named in the output, with nothing to check. Workspace-internal deps and checked versions with a matching unexpired exemption in `.github/dep-age-allowlist.json` (§1b) are exempt; a refused `dependencies`, `devDependencies`, `optionalDependencies` or `overrides` form fails the gate. Wired into the `test-unit` job. Its limits, stated: non-empty or malformed `resolutions` in root or workspace manifests are refused; it does not check `peerDependencies` (resolved from a range by the consumer's install) nor exact `devDependencies` pins (don't ship in our tarballs) — it reads the same registry publish timestamp Renovate does, so it is a second line against the cooldown being removed from the config — not against a release whose publish date lies.

Local runs without `--ci` can set `FLAIR_DEP_MIN_AGE_DAYS`, `FLAIR_DEP_KEEP_CURRENT` and `FLAIR_NPM_REGISTRY`; `--ci` refuses the first two when set and uses the committed defaults, and accepts `FLAIR_NPM_REGISTRY` only when it names a loopback host (the tests serve their fixture registry there; the gate does not check what serves it). The workflow check rejects any of these variables, and `FLAIR_CHECK_DEP_AGES_ROOT`, in the gate step's, its job's or the workflow's `env`. Not covered: an earlier step in the same job that starts its own registry on loopback and exports the variable through `$GITHUB_ENV`. That is a code change to the workflow, and review is what catches it.

Configurable:

```bash
# Run with a different threshold:
FLAIR_DEP_MIN_AGE_DAYS=14 node scripts/check-dep-ages.mjs

# Run against a private registry:
FLAIR_NPM_REGISTRY=https://my-registry.example/ node scripts/check-dep-ages.mjs
```

### Pre-commit secret-guard hook (already shipped, `ops/scripts/git-hooks/`)

Blocks at stage time:
- Secret-shaped filenames (`.pem`, `.key`, `.env*`, `*api-key*`, `*pat*`, `*secret*`, etc.)
- Embedded git clones added without a `.gitmodules` entry
- Any single staged file >2MB

Available in `ops/scripts/git-hooks/install.sh`. Required for any agent or operator with commit access.

### Flair pre-commit hook (`scripts/git-hooks/`)

Mirrors the CI test-unit gates locally so issues are caught at `git commit` time, not after the runner round-trip:

```bash
./scripts/git-hooks/install.sh
```

Runs three checks before each commit:
- `check-workspace-deps.mjs` — workspace internal-dep version lockstep
- `check-dep-ages.mjs` — supply-chain bake-time (≥7 days for the external dependency versions §2 describes)
- `check-impl-term-leaks.sh` — no Bead refs / impl labels in user-facing docs, `CHANGELOG.md`, or `.changelog/` <!-- docs-freshness-allow: names the files the gate scans -->

Bypass with `git commit --no-verify` when warranted (rare; CI will still catch you). Skip just the dep-ages check (the slowest one, ~2-5s of registry fetches) with `FLAIR_PRECOMMIT_SKIP_DEP_AGES=1 git commit`.

---

## Adopting this policy in a downstream project

If you're building on top of `@tpsdev-ai/flair-client` and want the same posture:

The guard is two files: `scripts/check-dep-ages.mjs` imports `./lib/check-dep-ages-collect.mjs` relative to itself, so copy both and keep `lib/` beside the script.

```bash
# Copy the dep-age guard into your repo (both files, same relative layout)
mkdir -p scripts/lib
curl -fsSL https://raw.githubusercontent.com/tpsdev-ai/flair/main/scripts/check-dep-ages.mjs \
  -o scripts/check-dep-ages.mjs
curl -fsSL https://raw.githubusercontent.com/tpsdev-ai/flair/main/scripts/lib/check-dep-ages-collect.mjs \
  -o scripts/lib/check-dep-ages-collect.mjs
chmod +x scripts/check-dep-ages.mjs

# Wire it into your CI as a fast pre-test step
- run: node scripts/check-dep-ages.mjs
```

The two files have no external dependencies — node 18+ is enough.

To adopt the same Renovate preset in your repo, make your `.github/renovate.json`:

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["github>tpsdev-ai/flair//.github/renovate-preset"]
}
```

Add `packageRules` only for your own exceptions. The preset carries no `@tpsdev-ai/**` exclusion: a repo whose own release process bumps tpsdev-ai workspace packages adds the same `{ "matchPackageNames": ["@tpsdev-ai/**"], "enabled": false }` rule flair keeps in `.github/renovate.json`, otherwise the preset assigns their minor, patch, pin and digest updates for the `bun` and `npm` managers the group name `non-major npm dependencies` (the majors rule sets `groupName: null`).

---

## Exceptions and incident response

- **Exempt an otherwise checked fresh security pin:** add a dated entry to `.github/dep-age-allowlist.json` naming the advisory (§1b). It is reviewed on the PR and expires on its own. Don't bypass silently.
- **Confirmed upstream compromise affecting Flair:** rotate any affected credential, revert the offending dep version, ship a patch release, file a public advisory at `github.com/tpsdev-ai/flair/security/advisories`. Notify Nathan immediately; don't act unilaterally.
- **Suspected (not confirmed) compromise:** open an issue with the evidence; treat it as P0 in our backlog until disproven.

---

## See also

- `scripts/check-workspace-deps.mjs` — the workspace-internal dep consistency gate
- `scripts/check-dep-ages.mjs` — the bake-time dep guard
- `ops/scripts/git-hooks/pre-commit-secret-guard.sh` — pre-commit secret blocker (cross-repo)
- `scripts/git-hooks/pre-commit` + `scripts/git-hooks/install.sh` — flair-specific pre-commit (mirrors test-unit CI gates)
