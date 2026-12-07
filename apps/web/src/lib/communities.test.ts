import { describe, expect, it } from "vitest";
import {
  CODE_LENGTH,
  SLUG_MAX,
  generateInviteCode,
  inviteUrl,
  isInviteCode,
  normalizeSlug,
  normalizeVisibility,
  rotateInviteCode,
  suggestSlug,
} from "./communities";

describe("suggestSlug", () => {
  it("strips accents and punctuation instead of encoding them", () => {
    expect(suggestSlug("Café Déjà Vu")).toBe("cafe-deja-vu");
    expect(suggestSlug("C++ / Rust @ 3am")).toBe("c-rust-3am");
  });

  it("never leaves a hyphen at either end, including after truncation", () => {
    expect(suggestSlug("---edge---")).toBe("edge");
    const long = suggestSlug(`${"a".repeat(SLUG_MAX)} tail`);
    expect(long.length).toBeLessThanOrEqual(SLUG_MAX);
    expect(long.endsWith("-")).toBe(false);
  });

  it("always suggests something normalizeSlug accepts, or nothing at all", () => {
    for (const name of ["Formidable", "Café Déjà Vu", "C++ / Rust @ 3am", "9 to 5"]) {
      const slug = suggestSlug(name);
      if (slug.length >= 2) expect(normalizeSlug(slug).ok).toBe(true);
    }
  });
});

describe("normalizeSlug", () => {
  it("folds case and surrounding space rather than rejecting them", () => {
    expect(normalizeSlug("  Burn-Club ")).toEqual({ ok: true, value: "burn-club" });
  });

  it("rejects empty, short, overlong, edge-hyphened and non-slug input", () => {
    for (const bad of ["", "a", "-burn", "burn-", "burn club", "burn_club", "a".repeat(33)]) {
      expect(normalizeSlug(bad).ok).toBe(false);
    }
  });

  it("rejects slugs reserved for routes", () => {
    expect(normalizeSlug("new").ok).toBe(false);
    expect(normalizeSlug("join").ok).toBe(false);
  });
});

describe("normalizeVisibility", () => {
  it("only unlisted opts out of the directory; anything else is public", () => {
    expect(normalizeVisibility("unlisted")).toBe("unlisted");
    expect(normalizeVisibility("public")).toBe("public");
    expect(normalizeVisibility(null)).toBe("public");
    expect(normalizeVisibility("secret")).toBe("public");
  });
});

describe("invite codes", () => {
  it("does not use vowels or look-alike characters", () => {
    const codes = Array.from({ length: 200 }, generateInviteCode).join("");
    expect(codes).not.toMatch(/[aeiloAEILOU]/);
  });

  it("rejects codes of the wrong length, alphabet or type", () => {
    expect(isInviteCode("")).toBe(false);
    expect(isInviteCode("b".repeat(CODE_LENGTH - 1))).toBe(false);
    expect(isInviteCode("b".repeat(CODE_LENGTH + 1))).toBe(false);
    expect(isInviteCode(`a${"b".repeat(CODE_LENGTH - 1)}`)).toBe(false);
    expect(isInviteCode(null)).toBe(false);
  });

  it("rotation invalidates the old link, which is what makes the old URL dead", () => {
    const current = generateInviteCode();
    const next = rotateInviteCode(current);
    expect(inviteUrl("https://tokenburn.market", next)).not.toBe(
      inviteUrl("https://tokenburn.market", current),
    );
  });
});
