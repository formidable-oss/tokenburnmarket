import { describe, expect, it } from "vitest";
import {
  MAX_OUTCOMES,
  normalizeClosesAt,
  normalizeOutcomeLabels,
  normalizeQuestion,
  normalizeShareAmount,
  resolutionTimeFor,
} from "./markets";

const NOW = new Date("2026-08-17T12:00:00Z");

describe("normalizeQuestion", () => {
  it("refuses nothing, a fragment, and a wall of text", () => {
    expect(normalizeQuestion("   ").ok).toBe(false);
    expect(normalizeQuestion("who?").ok).toBe(false);
    expect(normalizeQuestion("q".repeat(141)).ok).toBe(false);
  });
});

describe("normalizeOutcomeLabels", () => {
  it("drops the empty slots a half-filled form sends", () => {
    expect(normalizeOutcomeLabels(["@alex", "  ", "@theo", undefined, null])).toEqual({
      ok: true,
      value: ["@alex", "@theo"],
    });
  });

  it("needs two answers and takes at most eight", () => {
    expect(normalizeOutcomeLabels(["@alex", ""]).ok).toBe(false);
    expect(
      normalizeOutcomeLabels(Array.from({ length: MAX_OUTCOMES + 1 }, (_, i) => `o${i}`)).ok,
    ).toBe(false);
  });

  it("refuses two outcomes that say the same thing", () => {
    expect(normalizeOutcomeLabels(["@alex", "@Alex"]).ok).toBe(false);
  });
});

describe("normalizeClosesAt", () => {
  it("reads a zoneless datetime-local value as UTC", () => {
    const result = normalizeClosesAt("2026-08-18T09:30", NOW);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.toISOString()).toBe("2026-08-18T09:30:00.000Z");
  });

  it("keeps an explicit zone when one is given", () => {
    const result = normalizeClosesAt("2026-08-18T09:30:00+02:00", NOW);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.toISOString()).toBe("2026-08-18T07:30:00.000Z");
  });

  it("refuses a close in the past, one too soon, and one too far out", () => {
    expect(normalizeClosesAt("2026-08-17T11:00", NOW).ok).toBe(false);
    expect(normalizeClosesAt("2026-08-17T12:05", NOW).ok).toBe(false);
    expect(normalizeClosesAt("2028-08-17T12:00", NOW).ok).toBe(false);
    expect(normalizeClosesAt("not a time", NOW).ok).toBe(false);
    expect(normalizeClosesAt("", NOW).ok).toBe(false);
  });
});

describe("resolutionTimeFor", () => {
  it("leaves a day for a late sync", () => {
    expect(resolutionTimeFor(NOW).toISOString()).toBe("2026-08-18T12:00:00.000Z");
  });
});

describe("normalizeShareAmount", () => {
  it("rounds to the four decimals a position can hold", () => {
    expect(normalizeShareAmount("10.00005")).toEqual({ ok: true, value: 10.0001 });
    expect(normalizeShareAmount(2.5)).toEqual({ ok: true, value: 2.5 });
  });

  it("refuses nothing, zero, negatives and absurd sizes", () => {
    expect(normalizeShareAmount("").ok).toBe(false);
    expect(normalizeShareAmount("abc").ok).toBe(false);
    expect(normalizeShareAmount(0).ok).toBe(false);
    expect(normalizeShareAmount(-5).ok).toBe(false);
    expect(normalizeShareAmount(100_001).ok).toBe(false);
  });
});
