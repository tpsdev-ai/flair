- **Fabric provisioning registers its agent through the server's administrator command.** ([#3489](https://github.com/tpsdev-ai/flair/issues/3489))
  `flair init --target … --cluster-admin-user … --agent-id …` prepares with `agentAdd`: an
  instance without agents bootstraps, and one that already has agents takes ordinary mode.

  > **Heads-up:** With `--agent-id`, init now refuses these targets before it changes the
  > cluster: `http` to a host other than `127.0.0.1` or `localhost`, two hosts for the two
  > endpoints (`127.0.0.1` and `localhost` count as one), and a target with a path.
  > Provisioning a loopback target again with another key used to print "registered" and is
  > now refused: with an existing agent id, the run goes on only when the stored key is the
  > local one. When the result is unknown, init
  > exits 1 and prints a command that resumes without provisioning again. That command reads
  > `~/.tps/secrets/flair-fabric-hdb` for an `admin` this run created or updated, or the
  > reused cluster administrator's own password file. If the instance already has other
  > agents and this one was not stored, it stops and names `flair agent add`.
