import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { migrationProblems } from "./migration-guard";

const folder = new URL("../../drizzle/", import.meta.url);

describe("migrations treat every Builder alike (docs/adr/0011)", () => {
  it.each(readdirSync(folder).filter((name) => name.endsWith(".sql")))("%s", (name) => {
    expect(migrationProblems(readFileSync(new URL(name, folder), "utf8"))).toEqual([]);
  });

  it.each([
    "UPDATE usage_days u SET cost_usd = 1 FROM builders b WHERE b.handle = 'someone'",
    `UPDATE "builder_days" SET "cost_usd" = 1 WHERE "builder_days"."builder_id" = '7ba7cd00-470e-472d-a22e-a324055cb082'`,
    "DELETE FROM devices WHERE id = '7ba7cd00-470e-472d-a22e-a324055cb082'",
    "UPDATE builders SET region = 'RO' WHERE lower(handle) IN ('someone', 'other')",
    "UPDATE builders SET region = 'RO' WHERE handle = ANY(ARRAY['someone'])",
    "UPDATE builders SET region = 'RO' WHERE 'someone' = builders.handle",
    "INSERT INTO usage_days (day, cost_usd) VALUES ('2026-12-21', 1437.35)",
    "CREATE TEMP TABLE t AS SELECT * FROM (VALUES ('2026-12-21'::date, 1)) v; INSERT INTO usage_days SELECT * FROM t",
  ])("refuses %s", (sql) => {
    expect(migrationProblems(sql)).not.toEqual([]);
  });

  it.each([
    "-- reported by b.handle = 'someone'\nUPDATE usage_days SET trust_level = 'reported' WHERE receipt_count = 0",
    `UPDATE "devices" SET "can_trade" = true`,
    "UPDATE usage_days u SET cost_usd = 0 FROM devices d WHERE u.device_id = d.id AND u.day >= '2026-12-20'",
  ])("allows a rule for everyone: %s", (sql) => {
    expect(migrationProblems(sql)).toEqual([]);
  });
});
