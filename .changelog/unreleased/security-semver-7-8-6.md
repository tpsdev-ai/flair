- **semver 7.8.6.** Flair now pins semver 7.8.6 for its own copy, which clears the moderate
  range-parsing advisory GHSA-rfgr-cjwv-66j6 (semver >=7.0.0 <7.8.6) there. harper pins semver 7.8.5
  exactly, so an npm install of Flair still carries harper's own 7.8.5 copy; that copy is a dated audit
  exception until a harper release moves it.
