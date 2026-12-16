// The rollback delete reaches the operations API in either form it accepts: a
// direct `operation: "delete"` request or a SQL `DELETE` statement. Observers
// in the grant tests share these so a change of form cannot hide a delete.

export type OpsCall = Record<string, any>;

/** A direct `delete` operation or a SQL `DELETE` statement. */
export function isDeleteCall(call: OpsCall): boolean {
  return (
    call.operation === "delete" ||
    (call.operation === "sql" && /^\s*DELETE\s/i.test(String(call.sql ?? "")))
  );
}

/** Every delete call, in either form. */
export function deleteCalls(calls: OpsCall[]): OpsCall[] {
  return calls.filter(isDeleteCall);
}

/** Every SQL delete statement. */
export function sqlDeleteCalls(calls: OpsCall[]): OpsCall[] {
  return calls.filter((call) => call.operation === "sql" && /^\s*DELETE\s/i.test(String(call.sql ?? "")));
}

/** The id named by a SQL delete's `id = '...'` condition. */
export function deleteTargetId(call: OpsCall): string | undefined {
  return /id = '([^']*)'/.exec(String(call.sql ?? ""))?.[1];
}

/** The public key named by a SQL delete's `publicKey = '...'` condition. */
export function deleteTargetPublicKey(call: OpsCall): string | undefined {
  return /publicKey = '([^']*)'/.exec(String(call.sql ?? ""))?.[1];
}
