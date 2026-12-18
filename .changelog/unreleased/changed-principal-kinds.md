- **Agent POST, PUT and PATCH, AgentSeed, federation receipt, principal add, restore, MCP enable provisioning and IdP provisioning reject unsupported principal kinds.**
  This covers Agent POST, PUT and PATCH (including principal write-back and
  home stamping), AgentSeed, federation receipt, `flair principal add`,
  `flair restore`, and the kind input of the `flair mcp enable` provisioning
  flow and the IdP provisioner. Agent PUT and PATCH, AgentSeed, federation
  receipt, `flair principal add` and `flair restore --replace` also refuse a
  principal whose stored kind is disallowed. AgentSeed does not store
  a supplied kind. Omitting the kind still works on eligible principals.

  > **Heads-up:** `flair import` now refuses an export whose agent kind is
  > anything other than absent or `agent`, and imports nothing from it:
  > importing a human principal's export is not supported.
  > `flair principal add --kind human -- <id>` registers the human principal
  > without the export's data.
