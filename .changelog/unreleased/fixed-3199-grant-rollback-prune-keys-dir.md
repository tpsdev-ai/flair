- **A failed `flair mcp grant` rollback keeps both key files; `flair keys prune --apply` refuses a keys directory another user could replace.**

  A `flair mcp grant` rollback that cannot delete the Agent row it wrote keeps both key files and reports the failure, the row check and the reconciliation steps. `flair keys prune --apply` refuses a keys directory, or an ancestor of it, that a group or other user could replace, and a symlinked keys directory, naming the directory and the fix before it creates or moves anything.
