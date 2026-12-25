import { describe, expect, it } from "bun:test";
import {
  GRANT_VISIBILITY_REFUSAL,
  PREDECESSOR_VISIBILITY_CHANGED,
  PredecessorVisibilityChanged,
  applyGrantedVisibility,
  committedVisibilityDiffers,
  predecessorVisibilityChangedRefusal,
  grantVisibilityRefusal,
  grantedSuccessorVisibilityDenial,
  readVisibility,
  supersedeStands,
  visibilityChanges,
} from "../../resources/grant-visibility";

describe("grant-visibility: a write grant does not include changing a record's visibility", () => {
  it("reads visibility with the read predicate: only the literal private is private", () => {
    expect(readVisibility("private")).toBe("private");
    expect(readVisibility("shared")).toBe("shared");
    expect(readVisibility(undefined)).toBe("shared");
    expect(readVisibility(null)).toBe("shared");
  });

  it("a change is a change in who can read, in either direction", () => {
    expect(visibilityChanges("private", "shared")).toBe(true);
    expect(visibilityChanges("shared", "private")).toBe(true);
    expect(visibilityChanges(undefined, "private")).toBe(true);
    expect(visibilityChanges("private", "private")).toBe(false);
    expect(visibilityChanges(undefined, "shared")).toBe(false);
  });

  it("refuses a named visibility that reads differently, and leaves the body unchanged", async () => {
    for (const [prior, requested] of [["private", "shared"], ["shared", "private"]] as const) {
      const content: Record<string, any> = { visibility: requested };
      const res = applyGrantedVisibility(content, { visibility: prior }, requested);
      expect(res?.status).toBe(403);
      expect(await res!.json()).toEqual({
        error: GRANT_VISIBILITY_REFUSAL,
        message: "a write grant does not include changing a record's visibility; visibility is set by the owner or an admin. Name the visibility of the memory that `supersedes` names; a new memory may name none",
      });
      expect(content.visibility).toBe(requested);
    }
  });

  it("an omitted visibility carries the predecessor's over any default already on the body", () => {
    for (const requested of [undefined, null]) {
      const content: Record<string, any> = { visibility: "shared" };
      expect(applyGrantedVisibility(content, { visibility: "private" }, requested)).toBeNull();
      expect(content.visibility).toBe("private");
    }
    const legacy: Record<string, any> = { visibility: "private" };
    expect(applyGrantedVisibility(legacy, {}, undefined)).toBeNull();
    expect(legacy.visibility).toBe("shared");
  });

  it("a named visibility equal to the predecessor's is accepted", () => {
    const content: Record<string, any> = { visibility: "private" };
    expect(applyGrantedVisibility(content, { visibility: "private" }, "private")).toBeNull();
    expect(content.visibility).toBe("private");
  });

  it("a supersede stands when the stored row, its reference, its visibility and the closed predecessor stay as they are", () => {
    const closed = { visibility: "shared", validTo: "2026-01-01T00:00:00.000Z" };
    const stored = { visibility: "private", supersedes: "a" };
    expect(supersedeStands(stored, "a", closed, "private")).toBe(true);
    expect(supersedeStands({ supersedes: "a" }, "a", closed, "shared"), "no stored visibility reads as shared").toBe(true);
    expect(supersedeStands(null, "a", closed, "private"), "a new row").toBe(false);
    expect(supersedeStands(stored, "b", closed, "private"), "another reference").toBe(false);
    expect(supersedeStands({ visibility: "private" }, "a", closed, "private"), "no stored reference").toBe(false);
    expect(supersedeStands(stored, "a", closed, "shared"), "another visibility").toBe(false);
    for (const validTo of [undefined, null, ""]) {
      expect(supersedeStands(stored, "a", { ...closed, validTo }, "private"), "an open predecessor").toBe(false);
    }
  });

  it("the skill-version writer check applies only to a grant-authorized successor", () => {
    const grantedClose = { granteeId: "g", ownerId: "o" };
    const pred = { visibility: "private" };
    expect(grantedSuccessorVisibilityDenial({ kind: "update", predecessor: pred, successor: { visibility: "shared" }, grantedClose })?.status).toBe(403);
    expect(grantedSuccessorVisibilityDenial({ kind: "update", predecessor: pred, successor: { visibility: "private" }, grantedClose })).toBeNull();
    expect(grantedSuccessorVisibilityDenial({ kind: "update", predecessor: pred, successor: { visibility: "shared" }, grantedClose: null })).toBeNull();
    expect(grantedSuccessorVisibilityDenial({ kind: "create", predecessor: null, successor: { visibility: "shared" }, grantedClose: null })).toBeNull();
    expect(grantedSuccessorVisibilityDenial({ kind: "delete", predecessor: pred, grantedClose })).toBeNull();
  });

  it("the refusal is a fixed 403", async () => {
    const res = grantVisibilityRefusal();
    expect(res.status).toBe(403);
    expect(Object.keys(await res.json()).sort()).toEqual(["error", "message"]);
  });

  it("the close compares the predecessor's committed visibility with the successor's", () => {
    expect(committedVisibilityDiffers({ visibility: "private" }, "shared")).toBe(true);
    expect(committedVisibilityDiffers({ visibility: "shared" }, "private")).toBe(true);
    expect(committedVisibilityDiffers({}, "private")).toBe(true);
    expect(committedVisibilityDiffers({ visibility: "private" }, "private")).toBe(false);
    expect(committedVisibilityDiffers({}, "shared")).toBe(false);
    // The ordinary close handles a missing row separately.
    expect(committedVisibilityDiffers(null, "shared")).toBe(false);
    expect(committedVisibilityDiffers(undefined, "private")).toBe(false);
  });

  it("a committed-visibility mismatch is a fixed, named 409", async () => {
    const res = predecessorVisibilityChangedRefusal();
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(["error", "message"]);
    expect(body.error).toBe(PREDECESSOR_VISIBILITY_CHANGED);
    expect(body.message).toBe("the superseded record's visibility changed during this write; nothing was written. A new record that omits visibility carries its current visibility");
    expect(new PredecessorVisibilityChanged().message.startsWith(PREDECESSOR_VISIBILITY_CHANGED)).toBe(true);
  });
});
