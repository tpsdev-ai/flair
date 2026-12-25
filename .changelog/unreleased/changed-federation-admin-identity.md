- **A sync does not change the key or home of an agent that is an administrator on the receiving instance.**
  This holds whoever the sender is. A record of the agent's home that would is
  skipped whole as `agent_admin_identity_not_federated`; a record of another peer
  keeps `agent_identity_not_from_home`, and earlier checks keep their own
  reasons. An agent is an administrator there when its `role` is `"admin"` or
  `FLAIR_ADMIN_AGENTS` names its id.

  > **Heads-up:** an administrator's key is changed on each paired instance where
  > the agent is an administrator. `docs/federation.md` has the steps, under "An
  > agent's key, home and admin fields in a sync".
