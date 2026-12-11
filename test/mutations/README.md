# Mutation manifests

`scripts/ci/mutation-manifests.mjs` runs executable mutation manifests. A
manifest declares one file edit, the test that must catch it, and the assertion
text the test must report. Each entry runs in its own copy of the committed
tree, and the runner applies and restores the edit at the entry's path in that
copy.

## What the runner does not check

The runner runs repository code — install, build and test scripts from the PR's
own tree — with the same trust as the runner itself. It catches honest
mistakes: a mutation that does not fail the declared test, a test that does not
run, and residue a test leaves in tracked files or in non-ignored untracked
files (ignored paths such as build outputs are not checked; see step 7). It
refuses some changes those scripts make to the runner's inputs or git metadata,
such as an index flag or a staged edit, but a deliberate rewrite of either is
not guaranteed to be detected. Code run from the copy is not confined to it: a
script can write outside the copy, or replace a path in the copy with a symlink
that the runner's restore then writes through.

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
| `old` | non-empty; occurs exactly once in `file`; overlapping occurrences count as separate occurrences |
| `new` | differs from `old` |
| `profile` | `integration`; no shell |
| `suite` | repo-relative path to a regular file; every component from the copy root is checked with `lstat`, no component may be a symlink, and the resolved path must be inside the copy |
| `test` | see the name-filter rule below |
| `expect` | at least 12 UTF-16 code units (JavaScript string length); must appear in the target failure message |

The `file` and `suite` checks run on the entry copy immediately before each
suite run and before the mutation write.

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

Each focused run is asked to write a JUnit report; a missing report is refused with `E_UNPARSEABLE_REPORT`, and a phase timeout takes precedence over a missing report (`E_TIMEOUT`). The runner reads:

- One tokenizer both checks the report and builds the tree the runner reads, so a report is read exactly as it was checked. It is not a full XML 1.0 validator and accepts some inputs an XML parser refuses. The accepted report shape is: an
  optional byte-order mark, an optional XML declaration, exactly one
  `testsuites` root element, opening tags as a name followed by
  whitespace-separated double-quoted `name="value"` attributes, and every
  element closed in order, with no raw `]]>` in element text. Only whitespace may follow the root. Attribute values and element text may contain only the escapes `&lt;`, `&gt;`, `&amp;`, `&quot;`, `&apos;` and decimal or hexadecimal character references such as `&#10;` and `&#xA;`, and an attribute name may appear only once in a tag. The raw report must contain only XML 1.0 `Char` characters (`#x9`, `#xA`, `#xD`, `#x20`-`#xD7FF`, `#xE000`-`#xFFFD`, `#x10000`-`#x10FFFF`), and every decoded reference in an attribute value or element text must resolve to one of them; other raw characters are refused, and such a reference outside that range is refused. Comments, CDATA,
  processing instructions and DOCTYPE are refused.
- A testcase is executed when its element has no `<skipped>` child. Filtered
  tests are reported as `<skipped>` and are not counted.
- The full test name is `classname` split on `" > "`, reversed, then followed
  by `name`, joined with single spaces.
- When matching a mutated failure, `expect` is read only from the `message`
  attribute of the target's `<failure>` element, and only when that element's
  `type` is `AssertionError`.
- `expect` must be absent from every passing report.
- A selected testcase that fails with `type="TimeoutError"` (or a message containing "timed out")
  is reported as `E_TIMEOUT`, not as the declared assertion; a hook failure stays `E_HOOK_FAILURE`.

## Phases

Per entry, in a fresh copy under the runner's temporary directory:

1. `bun install --frozen-lockfile --offline` in the copy; the copy holds no `node_modules` before this install.
2. Build.
3. Focused run passes.
4. Focused run passes again. No tracked file in the working tree differs from the index (`git diff`), and the index matches the baseline tree described in step 7 (`git diff --cached`), or the entry is refused with `E_RESIDUE` before the mutation is written. Edits to a file carrying an index flag are covered by step 7; untracked files are not compared at this step.
5. Apply `old` → `new`, rebuild, focused run ends with an ordinary nonzero exit status and fails with `expect`. A timeout is `E_TIMEOUT`, checked first; a run terminated by a signal is `E_MUTATED_ABNORMAL_EXIT`, even when it wrote a failing report.
6. Restore the saved bytes, rebuild, focused run passes.
7. The tracked working tree and the index match the baseline tree recorded by `git write-tree` in the copy (the copy has no commit), and no non-ignored untracked files exist. Before this check, a tracked file whose `git ls-files -v` tag is lowercase (`assume-unchanged`) or `S` (`skip-worktree`) is refused with `E_INDEX_FLAGS`. Ignored paths such as build outputs are outside this check.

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
`E_MUTATION_SURVIVED`, `E_PRISTINE_FAIL`, `E_RESIDUE`, `E_MUTATED_ABNORMAL_EXIT`, `E_INDEX_FLAGS`,
`E_DIRTY_RESTORE`, `E_RESTORE_FAIL`.

## Self-tests

`test/mutations-selftest/mutations-selftest.test.ts` runs the runner against
fixture repositories under `test/mutations-selftest/fixtures/` and asserts the
named code for every code above.

The cases include:

- a timeout in the second pristine run, the mutated run, and the restored run
  is `E_TIMEOUT`
- a restored run that times out after changing the source is `E_TIMEOUT`
- a suite reached through a symlinked parent, or a build that replaces the
  suite with a symlink, is `E_SUITE`
- a tracked file carrying an index flag is `E_INDEX_FLAGS`
- an unborn repository is `E_COPY`
- a staged edit during the restored run is `E_RESIDUE`
- build and test children receive only `PATH`, `CI`, and the per-entry `HOME`
  and `TMPDIR`; ambient variables are absent in both
- a failing restored run is `E_RESTORE_FAIL`
- two manifest files are both loaded
- a test name with regex metacharacters selects only itself
- the per-copy install runs with `--offline`
- each entry gets a fresh copy
- a duplicate attribute name, including a duplicate `__proto__` attribute, is
  `E_UNPARSEABLE_REPORT`
- a character reference to `&#0;` or a surrogate, and a raw NUL or U+FFFE, are
  `E_UNPARSEABLE_REPORT`, while an unedited Bun report is accepted
- overlapping old text (`aa` in `aaa`) is `E_OLD_DUPLICATE`
- a build that times out only in the mutated phase or only in the restore phase
  is `E_TIMEOUT` with that phase's message
- a missing report for a passing mutated run and for a failing mutated run is
  `E_UNPARSEABLE_REPORT`
- a malformed global git configuration in the caller's `HOME` (one that makes
  `git status` fail), and a caller `GIT_INDEX_FILE`, do not affect the runner's
  git commands
- a nested describe name is accepted
- a truncated report with a matching testcase is `E_UNPARSEABLE_REPORT`
- a report with an unclosed element, or text before the root, is
  `E_UNPARSEABLE_REPORT`
- `E_EXPECT_PRESENT`, `E_FAILURE_TYPE`, `E_PRISTINE_FAIL`, `E_USAGE`,
  `E_MANIFEST_JSON`, `E_INVALID_FIELD`, `E_NO_ENTRIES`, `E_FILE_MISSING`,
  `E_NOT_GIT`, and `E_INSTALL` each have a case
