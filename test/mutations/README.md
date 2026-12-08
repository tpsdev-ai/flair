# Mutation manifests

`scripts/ci/mutation-manifests.mjs` runs executable mutation manifests. A
manifest declares one file edit, the test that must catch it, and the assertion
text the test must report. Each entry runs in its own copy of the committed
tree; the caller's work tree is not modified.

## Schema

`test/mutations/<feature>.json`:

```json
{
  "version": 1,
  "entries": [
    {
      "id": "agentseed-default-expiry",
      "file": "resources/AgentSeed.ts",
      "old": "stampEphemeralExpiry(record);",
      "new": ";",
      "profile": "integration",
      "suite": "test/integration/feed-ephemeral-expiry-e2e.test.ts",
      "test": "stored expiry updates AgentSeed ignores supplied expiry and stores a default for an ephemeral starter memory",
      "expect": "Received: NaN"
    }
  ]
}
```

Unknown fields at either level are refused. Every field is required.

| field | rule |
| --- | --- |
| `id` | unique across every manifest the runner loads |
| `file` | repo-relative path under `resources/`, `src/`, or `packages/<name>/src/`; every path component is a real directory or file, not a symlink |
| `old` | non-empty; occurs exactly once in `file` |
| `new` | differs from `old` |
| `profile` | `integration` or `unit-isolated`; no shell |
| `suite` | repo-relative path to a regular file; every component from the copy root is checked with `lstat`, no component may be a symlink, and the resolved path must be inside the copy |
| `test` | see the name-filter rule below |
| `expect` | at least 12 characters; must appear in the target failure message |

## Name-filter rule

`test` is Bun's test-name filter, written as the describe chain and title joined
outer to inner with single spaces. The runner derives the byte-exact argument by
escaping regular-expression metacharacters and anchoring both ends:

```js
filter = "^" + test.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
```

The runner passes it as `-t <filter>`. For example, a `test` of
`stored expiry updates AgentSeed ignores supplied expiry and stores a default for an ephemeral starter memory`
runs:

```text
bun test test/integration/feed-ephemeral-expiry-e2e.test.ts \
  -t '^stored expiry updates AgentSeed ignores supplied expiry and stores a default for an ephemeral starter memory$'
```

## JUnit reading rules

Each focused run writes a JUnit report. The runner reads:

- A testcase is executed when its element has no `<skipped>` child. Filtered
  tests are reported as `<skipped>` and are not counted.
- The full test name is `classname` split on `" > "`, reversed, then followed
  by `name`, joined with single spaces.
- `expect` is read only from the `message` attribute of the target's
  `<failure>` element, and only when that element's `type` is
  `AssertionError`.
- `expect` must be absent from every passing report.
- A failure with `type="TimeoutError"` (or a message containing "timed out")
  is reported as `E_TIMEOUT`, not as the declared assertion.

## Phases

Per entry, in a fresh copy under the runner's temporary directory:

1. `bun install --frozen-lockfile --offline` (no symlinked `node_modules`).
2. Build.
3. Focused run passes.
4. Focused run passes again.
5. Apply `old` → `new`, rebuild, focused run fails with `expect`.
6. Restore the saved bytes, rebuild, focused run passes.
7. Every tracked path in the working tree and the index matches the copy's initial commit, and no non-ignored untracked files exist. Ignored paths such as build outputs are outside this check.

Build and test phases receive only `PATH`, `CI`, and a per-entry `HOME` and
`TMPDIR` inside the scratch. The offline install reads Bun's package cache from
the caller's `HOME`.

## Error codes

The runner exits 0 only when every entry passes. Its JSON report and stderr use
these codes:

`E_USAGE`, `E_NO_MANIFESTS`, `E_MANIFEST_JSON`, `E_UNKNOWN_FIELD`,
`E_MISSING_FIELD`, `E_INVALID_FIELD`, `E_VERSION`, `E_NO_ENTRIES`,
`E_DUPLICATE_ID`, `E_PROFILE`, `E_EXPECT_SHORT`, `E_OLD_EMPTY`,
`E_NEW_EQUALS_OLD`, `E_SUITE`, `E_PATH_OUTSIDE_SOURCE`, `E_SYMLINK`,
`E_FILE_MISSING`, `E_OLD_NOT_FOUND`, `E_OLD_DUPLICATE`, `E_CALLER_DIRTY`,
`E_NOT_GIT`, `E_COPY`, `E_INSTALL`, `E_BUILD`, `E_UNPARSEABLE_REPORT`,
`E_HOOK_FAILURE`, `E_ZERO_TESTS`, `E_MULTIPLE_TESTS`, `E_OTHER_TEST_FAILED`,
`E_TIMEOUT`, `E_FAILURE_TYPE`, `E_FAILURE_TEXT`, `E_EXPECT_PRESENT`,
`E_MUTATION_SURVIVED`, `E_PRISTINE_FAIL`, `E_RESIDUE`, `E_DIRTY_RESTORE`,
`E_RESTORE_FAIL`.

## Codes without a self-test

`E_COPY`: the self-tests cannot make `git archive`, `tar`, or `git init` fail without faking the OS.

## Self-tests

`test/mutations-selftest/mutations-selftest.test.ts` runs the runner against
fixture repositories under `test/mutations-selftest/fixtures/` and asserts the
named code for every other code above.

The cases include:

- a timeout in the second pristine run, the mutated run, and the restored run
  is `E_TIMEOUT`
- a suite reached through a symlinked parent is `E_SUITE`
- a staged edit during the restored run is `E_RESIDUE`
- build and test children receive only `PATH`, `CI`, and the per-entry `HOME`
  and `TMPDIR`; ambient variables are absent in both
- a failing restored run is `E_RESTORE_FAIL`
- two manifest files are both loaded
- a test name with regex metacharacters selects only itself
- the per-copy install runs with `--offline`
- each entry gets a fresh copy
- a nested describe name is accepted
- a truncated report with a matching testcase is `E_UNPARSEABLE_REPORT`
- `E_EXPECT_PRESENT`, `E_FAILURE_TYPE`, `E_PRISTINE_FAIL`, `E_USAGE`,
  `E_MANIFEST_JSON`, `E_INVALID_FIELD`, `E_NO_ENTRIES`, `E_FILE_MISSING`,
  `E_NOT_GIT`, and `E_INSTALL` each have a case
