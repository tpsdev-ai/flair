// The rollback delete reaches the operations API in either form it accepts: a
// direct `operation: "delete"` request, or SQL text. These helpers recognize a
// direct delete and SQL text that, after optional leading whitespace, starts
// with `DELETE` followed by whitespace; the grant tests' observers share them.

export type OpsCall = Record<string, any>;

/** A direct `delete` operation, or SQL text starting with `DELETE` and whitespace. */
export function isDeleteCall(call: OpsCall): boolean {
  return (
    call.op === "remove" ||
    call.operation === "delete" ||
    (call.operation === "sql" && /^\s*DELETE\s/i.test(String(call.sql ?? "")))
  );
}

/** The calls the observer recognizes, in either form. */
export function deleteCalls(calls: OpsCall[]): OpsCall[] {
  return calls.filter(isDeleteCall);
}

/** The calls whose SQL text starts with `DELETE` plus whitespace. */
export function sqlDeleteCalls(calls: OpsCall[]): OpsCall[] {
  return calls.filter((call) => call.operation === "sql" && /^\s*DELETE\s/i.test(String(call.sql ?? "")));
}

/** The id named by a SQL delete's `id = '...'` condition. */
export function deleteTargetId(call: OpsCall): string | undefined {
  if (call.op === "remove") return typeof call.id === "string" ? call.id : undefined;
  return /id = '([^']*)'/.exec(String(call.sql ?? ""))?.[1];
}

/** The public key named by a SQL delete's `publicKey = '...'` condition. */
export function deleteTargetPublicKey(call: OpsCall): string | undefined {
  return /publicKey = '([^']*)'/.exec(String(call.sql ?? ""))?.[1];
}
