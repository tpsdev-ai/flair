- **The Agent writers listed below refuse a supplied kind other than `agent`, `human` or absent.**
  This covers Agent POST, PUT and PATCH (including principal write-back and
  home stamping), AgentSeed, federation receipt, `flair principal add`,
  `flair restore`, and the kind input of the `flair mcp enable` provisioning
  flow and the IdP provisioner. Agent PUT and PATCH, AgentSeed, federation
  receipt, `flair principal add` and `flair restore --replace` also refuse to
  change a principal whose stored kind is disallowed. AgentSeed does not store
  a supplied kind. Omitting the kind still works on eligible principals.
  `flair import` now refuses an export whose agent kind is anything other than
  absent or `agent`; register a human principal with
  `flair principal add <id> --kind human` instead.
