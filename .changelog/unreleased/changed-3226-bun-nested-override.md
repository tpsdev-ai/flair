- **Bun 1.4.5 and n8n-workflow 1.120.37 retire the GHSA-vpcf audit exception.** ([#3228](https://github.com/tpsdev-ai/flair/pull/3228))
  The pinned Bun honours npm-style nested overrides, so the n8n package's build
  and test dependency gets its own zod 3.25.67 while every other zod stays at
  4.6.7. CI jobs, the three pinned Docker build stages and the `.cursor`
  bootstrap use Bun 1.4.5, and the dated exception for GHSA-vpcf-gvg4-6qwr is
  removed.
