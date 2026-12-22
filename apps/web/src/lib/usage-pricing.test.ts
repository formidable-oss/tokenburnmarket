import { describe, expect, it } from "vitest";
import { PRICE_VERSION, priceUsage } from "./usage-pricing";
import snapshot from "./usage-rates.json";

const sample = {
  provider: "codex",
  model: "gpt-6.3-astra",
  inputTokens: 1_000_000,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

describe("server usage pricing", () => {
  it("pins one auditable snapshot and a policy revision", () => {
    expect(PRICE_VERSION).toBe(`litellm-${snapshot.revision.slice(0, 12)}-v1`);
    expect(snapshot.source).toContain(`/${snapshot.revision}/`);
    for (const [model, prices] of Object.entries(snapshot.usdPerMillion)) {
      expect(prices, model).toHaveLength(5);
      expect(prices.every((price) => Number.isFinite(price) && price >= 0), model).toBe(true);
      expect(priceUsage({ ...sample, model }), model).toBe(prices[0]);
    }
  });

  it("ignores the supplied dollar amount, including for an unpriced model", () => {
    for (const costUsd of [0, 0.01, 1_000_000]) {
      const row = { ...sample, costUsd };
      expect(priceUsage(row)).toBe(8);
      expect(priceUsage({ ...row, model: "unknown" })).toBeNull();
    }
  });

  it("prices disjoint counters exactly once at standard rates even on a large day", () => {
    const row = {
      ...sample,
      cachedInputTokens: 2_000_000,
      cacheWriteTokens: 3_000_000,
      outputTokens: 4_000_000,
      reasoningTokens: 5_000_000,
    };
    expect(priceUsage(row)).toBe(8 + 0.8 + 30 + 160 + 200);
    expect(priceUsage({ ...row, model: "claude-opus-5-5" })).toBe(4 + 0.4 + 15 + 80 + 100);
    // No published cache write price. Fallback to input. Reasoning uses output.
    expect(priceUsage({ ...row, model: "gemini-4-neon" })).toBe(3 + 0.3 + 9 + 60 + 75);
    // A published free cache write rate must stay zero.
    expect(priceUsage({ ...row, model: "deepseek-flash" })).toBe(11.112);
  });

  it("rounds combined picodollars once, half up at a microdollar", () => {
    const row = { ...sample, model: "gpt-6-luna", inputTokens: 4 };
    expect(priceUsage(row)).toBe(0);
    expect(priceUsage({ ...row, cachedInputTokens: 9 })).toBe(0);
    expect(priceUsage({ ...row, cachedInputTokens: 10 })).toBe(0.000001);
    expect(priceUsage({ ...sample, inputTokens: 0 })).toBe(0);
    expect(priceUsage({ ...sample, inputTokens: 0, reasoningTokens: 1 })).toBe(0.00004);
  });

  it("exposes excessive totals to ingestion instead of treating them as unpriced", () => {
    expect(priceUsage({ ...sample, outputTokens: Number.MAX_SAFE_INTEGER })).toBeGreaterThan(1e6);
  });

  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "refuses invalid counts (%s)", (count) => {
      expect(priceUsage({ ...sample, reasoningTokens: count })).toBeNull();
    },
  );

  it.each([
    ["claude", "claude-sonnet-4-5-20250929", 3],
    ["claude", "claude-opus-4-1", 15],
    ["claude", "claude-opus-4-7[1m]", 5],
    ["claude", "claude-fable-5-2", 8],
    ["codex", "gpt-5.3-codex", 1.75],
    ["codex", "gpt-5.6-sol", 5],
    ["codex", "gpt-astra-latest", 8],
    ["opencode", "gpt-5", 1.25],
    ["opencode", "openai/gpt-6.2-sol", 2],
    ["opencode", "anthropic/claude-opus-5-5", 4],
    ["opencode", "opencode/claude-haiku-4.5", 1],
    ["opencode", "z-ai/glm-5.3", 1.4],
    ["pi", "[pi] eu.anthropic.claude-opus-5-5", 4],
    ["pi", "[pi] us.anthropic.claude-opus-4-20250514-v1:0", 15],
    ["pi", "[pi] global.openai.gpt-6.3-astra", 8],
    ["pi", "[pi] grok-4.7", 2],
    ["openclaw", "[openclaw] gpt-5.4-mini", 0.75],
    ["antigravity", "gemini-3.8-flash-high", 0.75],
    ["antigravity", "gemini-4-hydrogen-tiered-xhigh", 1.5],
    ["gemini", "gemini-3.6-flash@default", 0.75],
    ["claude", "claude-opus-5-6", 4],
    ["claude", "claude-sonnet-5-6", 2],
    ["gemini", "gemini-4-helium", 1.5],
    ["grok", "grok-4.7-build-fast", 2],
    ["droid", "glm-5-1", 1.4],
    ["cursor", "claude-4.5-opus-high-thinking", 5],
    ["cursor", "claude-opus-5-5-medium", 4],
    ["cursor", "gpt-5.5-medium", 5],
  ])("prices %s / %s at the canonical base rate", (provider, model, inputRate) => {
    expect(priceUsage({ ...sample, provider, model })).toBe(inputRate);
  });

  it.each([
    "constructor", "__proto__", "default", "opus", "gpt", "gpt-5.99", "gpt-5.3-codex-spark",
    "gpt-6.3-astra-extra", "unknown/gpt-6.3-astra", "openai/claude-opus-5-5",
    "gemini-4-hydrogen-tiered-latest", "claude-opus-5-5-20990101", "claude-opus-5-5:test",
    "[pi] gpt-6.3-astra", "foo gpt-5", "gpt-5.5-medium", "gpt-5-free", "gpt-5 ",
  ])("does not guess a price for %s", (model) => {
    expect(priceUsage({ ...sample, model })).toBeNull();
  });
});
