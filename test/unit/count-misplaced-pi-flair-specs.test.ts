// flair#1342 — countMisplacedPiFlairSpecs: the pure re-check behind the
// doctor pi branch's fixed count. `wirePi` can report ok without moving
// anything (a hold), so the caller re-reads the USER file and asks this
// helper how many npm: pi-flair specs are still under `extensions`.
import { describe, it, expect } from "bun:test";

import { countMisplacedPiFlairSpecs, piFixedFromReread } from "../../src/doctor-client.ts";
import { PI_FLAIR_PACKAGE } from "../../src/install/clients.ts";

describe("countMisplacedPiFlairSpecs", () => {
  it("reports readable=false for a null raw text", () => {
    const r = countMisplacedPiFlairSpecs(null);
    expect(r.readable).toBe(false);
    expect(r.remaining).toBe(0);
  });

  it("reports readable=false for unparseable text", () => {
    const r = countMisplacedPiFlairSpecs("{not json");
    expect(r.readable).toBe(false);
    expect(r.remaining).toBe(0);
  });

  it("counts an npm: pi-flair spec still under extensions", () => {
    const raw = JSON.stringify({ extensions: [`npm:${PI_FLAIR_PACKAGE}@0.64.0`] });
    const r = countMisplacedPiFlairSpecs(raw);
    expect(r.readable).toBe(true);
    expect(r.remaining).toBe(1);
  });

  it("counts nothing when the config is clean (no npm: spec under extensions)", () => {
    const raw = JSON.stringify({ packages: [`npm:${PI_FLAIR_PACKAGE}@0.64.0`] });
    const r = countMisplacedPiFlairSpecs(raw);
    expect(r.readable).toBe(true);
    expect(r.remaining).toBe(0);
  });
});

describe("piFixedFromReread", () => {
  it("reports readable=false and no fix for a null raw text", () => {
    const r = piFixedFromReread(2, null);
    expect(r.readable).toBe(false);
    expect(r.fixed).toBe(0);
  });

  it("reports readable=false and no fix for unparseable text", () => {
    const r = piFixedFromReread(2, "{not json");
    expect(r.readable).toBe(false);
    expect(r.fixed).toBe(0);
  });

  it("counts the full before-count when the file is clean after the fix", () => {
    const raw = JSON.stringify({ packages: [`npm:${PI_FLAIR_PACKAGE}@0.64.0`] });
    const r = piFixedFromReread(2, raw);
    expect(r.readable).toBe(true);
    expect(r.fixed).toBe(2);
  });

  it("counts only the specs removed from extensions when one is still misplaced", () => {
    const raw = JSON.stringify({ extensions: [`npm:${PI_FLAIR_PACKAGE}@0.64.0`] });
    const r = piFixedFromReread(2, raw);
    expect(r.readable).toBe(true);
    expect(r.fixed).toBe(1);
  });

  it("never counts below zero when more specs remain than were misplaced before", () => {
    const raw = JSON.stringify({ extensions: [`npm:${PI_FLAIR_PACKAGE}@0.64.0`, `npm:${PI_FLAIR_PACKAGE}@0.65.0`] });
    expect(piFixedFromReread(1, raw)).toEqual({ readable: true, fixed: 0 });
  });
});
