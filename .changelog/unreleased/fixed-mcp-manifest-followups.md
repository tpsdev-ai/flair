- **Atomic MCP manifest writes now serialize concurrent updates and validate the manifest parent directory.**

  `grantMcpClient` and `revokeMcpClient` in `src/commands/mcp.ts` serialize updates with `withManifestLock` and check the manifest directory with `ensureAgentKeysDir`, while `writeMcpClientManifest` documents symlink replacement and `test/unit/mcp-manifest-atomic-3211.test.ts` adds concurrency, symlinked-parent, and restrictive-umask coverage.
