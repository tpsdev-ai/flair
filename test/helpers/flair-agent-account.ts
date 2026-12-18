/** The Harper user a verified non-admin agent resolves to under the request gate. */
import { FLAIR_AGENT_PERMISSION, FLAIR_AGENT_ROLE_NAME, FLAIR_AGENT_USERNAME } from "../../src/lib/flair-agent-role.js";

export const PROVISIONED_AGENT_ACCOUNT = {
  active: true,
  username: FLAIR_AGENT_USERNAME,
  role: { role: FLAIR_AGENT_ROLE_NAME, permission: FLAIR_AGENT_PERMISSION },
};

/** The provisioned account when `name` is its username, otherwise null. */
export function provisionedAgentAccountFor(name: string): typeof PROVISIONED_AGENT_ACCOUNT | null {
  return name === FLAIR_AGENT_USERNAME ? PROVISIONED_AGENT_ACCOUNT : null;
}
