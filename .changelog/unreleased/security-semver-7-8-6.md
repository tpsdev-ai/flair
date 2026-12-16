- **semver 7.8.6.** Flair now pins semver 7.8.6 for its own copy, which is outside the moderate
  range-parsing advisory GHSA-rfgr-cjwv-66j6 (semver >=7.0.0 <7.8.6).

  > **Heads-up:** Harper 5.3.6 bundles semver 7.8.5 in its own node_modules; the npm consumer install audited by CI and Flair's Bun development install both retain that copy alongside Flair's own 7.8.6. The npm audit exception expires 2027-01-16 and can be retired earlier when Flair adopts a Harper release resolving semver 7.8.6 or later, or stops depending on Harper.
