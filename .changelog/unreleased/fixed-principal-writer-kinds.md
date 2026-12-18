- **Principal writes refuse a stored kind that may not act.** `flair principal promote`,
  `flair principal add` and `flair agent rotate-key` read the target row first and
  refuse, before any key, backup or write, when its stored kind is not `agent` or
  `human`; `POST /AgentKeyRegister` refuses the same rows with the principal
  policy's 403 before consuming a pending key.
