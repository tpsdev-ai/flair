- **domutils 4.1.1 and hono 4.13.26 in Flair's own lockfile.** ([#3540](https://github.com/tpsdev-ai/flair/pull/3540)) Two exact root overrides move the domutils
  copies that linkedom's packages bring into the development install from 4.0.2 and 3.2.2 to 4.1.1, and
  hono from 4.13.16 to 4.13.26, which clears GHSA-42h4-gpjh-8xhf, GHSA-qx47-vpjg-465w,
  GHSA-f3vc-4w2g-4762, GHSA-5pwf-qwq7-cwxj, GHSA-pvqx-4ghw-x6gp and GHSA-fchq-xxfc-3c5m there.

  > **Heads-up:** when another project installs a published Flair package, npm ignores the overrides in
  > Flair's package.json and chooses the versions itself.
