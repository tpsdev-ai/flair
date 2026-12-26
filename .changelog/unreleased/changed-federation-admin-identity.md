- **A sync does not change the key or home of an agent that is an administrator on the receiving instance.** ([#3609](https://github.com/tpsdev-ai/flair/pull/3609))
  This holds whoever the sender is. A record of the agent's home that would change
  either is skipped whole as `agent_admin_identity_not_federated`; a record of another peer
  keeps `agent_identity_not_from_home`, and earlier checks keep their own
  reasons. An agent is an administrator there when its `role` is `"admin"` or
  `FLAIR_ADMIN_AGENTS` names its id.

  > **Heads-up:** when you change the key of such an agent, change it yourself on each
  > paired instance where it is an administrator. `docs/federation.md` has the steps,
  > under "An agent's key, home and admin fields in a sync".
