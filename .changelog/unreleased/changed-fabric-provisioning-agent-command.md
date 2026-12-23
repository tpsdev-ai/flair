- **Fabric provisioning registers its agent through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  `flair init --target … --cluster-admin-user … --agent-id …` prepares with `agentAdd`, so an
  empty roster bootstraps and a provisioned instance takes ordinary mode. The endpoints are
  checked before the first cluster write, and an unknown result prints how to resume.

  > **Heads-up:** Provisioning a loopback target again with another key used to print
  > "registered" and is now refused: with an existing agent id, the run goes on only when
  > the stored key is the local one.
