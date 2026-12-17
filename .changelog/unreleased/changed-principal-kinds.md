- **Agent writers refuse a supplied kind other than `agent`, `human` or absent, and refuse changing a principal whose stored kind is disallowed.**
  This covers Agent POST, PUT and PATCH (including principal write-back and
  home stamping), AgentSeed, federation receipt, `flair principal add`,
  `flair restore`, and the `flair mcp enable` and IdP provisioner kind input;
  legacy writes to eligible principals remain supported.
  `flair import` now refuses an export whose agent kind is anything other than
  absent or `agent`; register a human principal with
  `flair principal add <id> --kind human` instead.
