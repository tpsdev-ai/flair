- **node-forge 1.5.0 in Flair's own lockfile.** ([#3677](https://github.com/tpsdev-ai/flair/pull/3677)) An exact root override moves the copy
  there from 1.4.4 to 1.5.0, which clears GHSA-4f24-j528-49r3, GHSA-j9p8-jr9h-jf4f, GHSA-q5xr-2c22-5qfr and
  GHSA-v27q-xm59-5w47 there.

  > **Heads-up:** Harper 5.4.6 ships node-forge 1.4.0 inside its own package, so an install of Flair still has
  > that copy. Flair's npm audit exceptions for it expire 2027-01-16.
