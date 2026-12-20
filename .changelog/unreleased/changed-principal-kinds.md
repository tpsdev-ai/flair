- **Agent writes reject explicit principal kinds other than `agent` and `human`.** ([#3443](https://github.com/tpsdev-ai/flair/pull/3443))
  The same rule applies to AgentSeed, federation receipt, `flair principal add`, `flair restore` and identity provisioning through `flair mcp enable`. AgentSeed validates the supplied kind without storing it. Agent PUT and PATCH, AgentSeed, federation receipt and `flair restore --replace` also check the existing principal’s kind.

  > **Heads-up:** `flair import` requires the exported agent kind to be absent or `agent`. To register a human without importing the export, use `flair principal add --kind human -- <id>`.
