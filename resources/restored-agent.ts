/**
 * The row that `restoreAgent` (resources/AgentAdminMutation.ts) creates from an archived Agent row (flair#2703).
 */
import { AGENT_HOME_FIELD, isForeignAgentHome } from "../src/lib/agent-home-fields.js";
import { decodeAgentPublicKey } from "../src/lib/agent-public-key.js";
import { isAgentKindInput } from "../src/lib/principal-kind.js";
import { agentRecordIsAdmin } from "./agent-admin.js";
import { utcIsoMillis } from "./memory-durability.js";
import { checkFieldTypes } from "./write-field-types.js";

/** What every restored row takes over; an absent field stays absent, except `createdAt`. Other fields of the archived row are dropped, except below. */
const ARCHIVED_FIELDS = [
  "id", "name", "displayName", "kind", "type", "status", "publicKey", "defaultTrustTier", "role", "runtime", "runtimeEndpoint", "subjects", "createdAt",
] as const;
/** What the agent of another instance keeps too, and its `updatedAt`, so that its home can still change it, its key included. */
const OTHER_HOME_FIELDS = [AGENT_HOME_FIELD, "_originatorInstanceId", "_syncedFrom", "_syncedAt"] as const;
/** The texts that stand for a key: not registered yet, an IdP login, an MCP login. */
const KEY_PLACEHOLDER = /^(?:pending|idp:[^:\p{Cc}\p{Cs}]+:[^\p{Cc}\p{Cs}]+|mcp-oauth:[^\p{Cc}\p{Cs}]+)$/u;

/** The first field of an archived row that cannot be restored, or null. */
export function archivedAgentProblem(table: unknown, id: string, agent: Record<string, any>): string | null {
  if (agent.id !== id) return "id";
  try { checkFieldTypes(table, agent); } catch (err: any) {
    if (err?.code !== "ValidationError") throw err;
    return err.detail[0].path;
  }
  if (!agent.name) return "name";
  if (!isAgentKindInput(agent.kind)) return "kind";
  const key = agent.publicKey ?? "";
  // A real key in one of the forms that sign-in reads: base64url, base64 or hex.
  if (!KEY_PLACEHOLDER.test(key) && (/\s/.test(key) || decodeAgentPublicKey(key) === null)) return "publicKey";
  if (agent._originatorInstanceId != null && typeof agent._originatorInstanceId !== "string") return "_originatorInstanceId";
  if (agent._syncedFrom == null && agent._syncedAt == null) return null;
  if (typeof agent._syncedFrom !== "string" || agent._syncedFrom === "") return "_syncedFrom";
  return Number.isFinite(utcIsoMillis(agent._syncedAt)) ? null : "_syncedAt";
}

/**
 * The row to create. `source` is the id of the instance that was backed up, null when the archive does not name it;
 * then only the instance that sent the row counts as another home. `home` is this instance.
 */
export function restoredAgentRecord(agent: Record<string, any>, source: string | null, now: string, home: string | null): Record<string, unknown> {
  const archivedHome = agent[AGENT_HOME_FIELD];
  const otherHome = isForeignAgentHome(agent, home) && (source === null ? archivedHome === agent._syncedFrom : archivedHome !== source);
  const record: Record<string, unknown> = { [AGENT_HOME_FIELD]: home, updatedAt: otherHome ? agent.updatedAt : now };
  const fields: readonly string[] = otherHome ? [...ARCHIVED_FIELDS, ...OTHER_HOME_FIELDS] : ARCHIVED_FIELDS;
  for (const field of fields) if (agent[field] !== undefined) record[field] = agent[field];
  if (!Number.isFinite(utcIsoMillis(record.createdAt))) record.createdAt = now;
  // The later `updatedAt` wins a federation merge: without a past time, no change of its home is refused as older.
  if (!(utcIsoMillis(record.updatedAt) <= Date.parse(now))) delete record.updatedAt;
  // `role` decides, `admin` mirrors it (resources/agent-admin.ts).
  record.admin = agentRecordIsAdmin(record);
  return record;
}
