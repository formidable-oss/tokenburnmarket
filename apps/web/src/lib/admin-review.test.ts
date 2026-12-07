import { describe, expect, it } from "vitest";
import { planReview } from "./admin-review";

describe("review decisions", () => {
  it("clears a quarantined row on either approval and not on keep", () => {
    expect(planReview("quarantined", "verified")).toEqual({ trustLevel: "verified", clears: true });
    expect(planReview("quarantined", "reported")).toEqual({ trustLevel: "reported", clears: true });
    expect(planReview("quarantined", "keep")).toEqual({
      trustLevel: "quarantined",
      clears: false,
    });
  });
});
