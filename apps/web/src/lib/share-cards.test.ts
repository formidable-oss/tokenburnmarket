import { describe, expect, it } from "vitest";
import {
  boardCard,
  CARD_BOARD_ROWS,
  CARD_OUTCOMES,
  marketCard,
  profileCard,
} from "./share-cards";

describe("profileCard", () => {
  const card = profileCard({
    handle: "alexconstantin",
    weekCostUsd: 412.4,
    monthCostUsd: 1830.9,
    creditBalance: 179.3234,
    trust: "reported",
  });

  it("shows burn this week, burn this month and credits, rounded", () => {
    expect(card.rows?.map((row) => [row.label, row.value])).toEqual([
      ["this week", "$412"],
      ["this month", "$1,831"],
      ["credits", "179"],
    ]);
  });
});

describe("marketCard", () => {
  const card = marketCard({
    question: "Who burns most this week in the formidable community?",
    scopeLine: "community · formidable",
    closesLine: "closes in 3d",
    outcomes: [
      { label: "@mira", price: 0.19 },
      { label: "@alex", price: 0.42 },
      { label: "someone else with a very long label", price: 0.08 },
      { label: "@theo", price: 0.31 },
    ],
  });

  it("quotes the three likeliest outcomes, dearest first", () => {
    expect(card.rows).toHaveLength(CARD_OUTCOMES);
    expect(card.rows?.map((row) => row.label)).toEqual(["@alex", "@theo", "@mira"]);
    expect(card.rows?.map((row) => row.value)).toEqual(["42¢", "31¢", "19¢"]);
  });

  it("shortens a question that would not fit", () => {
    const long = marketCard({
      question: "w".repeat(140),
      scopeLine: "global",
      closesLine: "closes in 1d",
      outcomes: [],
    });
    expect(long.headline.length).toBeLessThanOrEqual(90);
    expect(long.rows).toEqual([]);
  });
});

describe("boardCard", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    rank: i + 1,
    handle: `builder${i + 1}`,
    value: `$${100 - i}`,
  }));

  it("shows five ranks with zero-padded numbers", () => {
    const card = boardCard({ name: "Europe", period: "week", metric: "cost", rows, kind: "region" });
    expect(card.rows).toHaveLength(CARD_BOARD_ROWS);
    expect(card.rows?.[0]).toEqual({ label: "01 builder1", value: "$100" });
    expect(card.panelTitle).toBe("top 5 by cost");
  });
});
