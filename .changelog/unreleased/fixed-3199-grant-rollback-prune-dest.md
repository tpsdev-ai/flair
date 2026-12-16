- **A failed `flair mcp grant` rollback leaves a replaced Agent row alone and asks for reconciliation; key pruning archives only into the directory it checked.**

  When the rollback cannot confirm a delete of the row that carries the grant's public key, the key files are kept and the error names the check and remedy. When the archive path changes after its check, the key is moved back to where it was and the error names the path.
