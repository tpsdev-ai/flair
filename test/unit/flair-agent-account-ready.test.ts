// The gate's wait on the start-time provisioning of the agent account
// (src/lib/flair-agent-account-ready.ts).
import { describe, expect, it } from "bun:test";
import { flairAgentAccountSettled, holdAgentRequestsUntil } from "../../src/lib/flair-agent-account-ready";

function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Whether `p` settles within `ms`. */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let done = false;
  void p.then(() => { done = true; }, () => { done = true; });
  await new Promise((resolve) => setTimeout(resolve, ms));
  return done;
}

describe("flairAgentAccountSettled", () => {
  it("waits until the provisioning settles", async () => {
    const provisioning = deferred();
    const outcome = holdAgentRequestsUntil(Promise.resolve(), provisioning.promise, 10_000);
    expect(await settlesWithin(flairAgentAccountSettled(), 30)).toBe(false);
    provisioning.resolve();
    expect(await settlesWithin(flairAgentAccountSettled(), 30)).toBe(true);
    expect(await outcome).toBe("settled");
  }, 5_000);

  it("a failed provisioning ends the wait without rejecting", async () => {
    const provisioning = deferred();
    const outcome = holdAgentRequestsUntil(Promise.resolve(), provisioning.promise, 10_000);
    provisioning.reject(new Error("injected failure"));
    await flairAgentAccountSettled();
    expect(await outcome).toBe("settled");
  }, 5_000);

  it("ends the wait at the limit when the provisioning has not settled", async () => {
    const provisioning = deferred();
    const outcome = holdAgentRequestsUntil(Promise.resolve(), provisioning.promise, 40);
    expect(await settlesWithin(flairAgentAccountSettled(), 10)).toBe(false);
    expect(await outcome).toBe("timed-out");
    expect(await settlesWithin(flairAgentAccountSettled(), 10)).toBe(true);
    provisioning.resolve();
  }, 5_000);

  it("counts the limit from when the provisioning starts", async () => {
    const started = deferred();
    const provisioning = deferred();
    const outcome = holdAgentRequestsUntil(started.promise, provisioning.promise, 40);
    expect(await settlesWithin(outcome, 80)).toBe(false);
    started.resolve();
    // Still held for a moment after provisioning starts: the limit counts from
    // that start, not from the call.
    expect(await settlesWithin(outcome, 20)).toBe(false);
    expect(await outcome).toBe("timed-out");
    provisioning.resolve();
  }, 5_000);
});
