- **n8n-workflow 3.7.3 for the n8n package's build and tests.** It peers zod
  ^4.6.7, so the lockfile resolves one zod (4.6.7) and the dated audit exception
  for GHSA-mrhx-c7xc-m3w5 is gone. The published package keeps its
  `n8n-workflow: "*"` peer and its dependencies, and the host tests cover an
  n8n 1.x host and n8n-workflow 3.7.3.
