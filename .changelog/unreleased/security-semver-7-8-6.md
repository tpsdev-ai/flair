- **semver 7.8.6.** Flair now pins semver 7.8.6 for its own copy, which is outside the moderate
  range-parsing advisory GHSA-rfgr-cjwv-66j6 (semver >=7.0.0 <7.8.6). harper bundles semver 7.8.5, so
  every install of Flair, npm or Bun, still carries that copy under node_modules/harper/node_modules;
  it is a dated audit exception until a harper release moves it.
