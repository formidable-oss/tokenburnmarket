/*
  The Sync store against a real Postgres. sync.test.ts proves the rules against
  maps; this proves the SQL under them: the batched foreign-receipt lookup keeps
  each row's receipts under its own model, the stored figures and bytea
  fingerprints read back in the shape the rules compare, an Admin's latest
  decision is read per row, and machine verdicts land on the rows they name.
  Runs against DATABASE_URL when there is one and skips itself when there is not.
*/
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateDeviceKeyPair, createSignedSync, SYNC_TRIGGER_HEADER, type SyncDay, type SyncPayload } from "@tokenburnmarket/core";
import { db } from "@/db";
import { builderDays, builders, devices, quarantineReviews, runtimeTurns, usageDays } from "@/db/schema";
import { drizzleResolutionStore } from "./resolution-store";
import { devicesWithUsage } from "./device-queries";
import { applySync, regroupMachines, restoreRetiredQuarantines, rollupBuilderDays } from "./sync";
import { drizzleSyncStore as measuredStore } from "./sync-store";
import { priceUsage, PRICE_VERSION } from "./usage-pricing";
import { issueDeviceToken } from "./device-auth";
import { POST } from "@/app/api/sync/route";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

// Historical fixtures exercise dedupe, Admin decisions and rollups separately
// from the live measurement path, covered below against the same database.
const drizzleSyncStore: typeof measuredStore = {
  ...measuredStore,
  async measure(rows) {
    return new Map(rows.map((row) => [row, { row: { ...row, measurement: "legacy" as const, priceVersion: null } }]));
  },
};

/** .env.local is where a developer keeps the dev database; vitest does not read it. */
function databaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const text = readFileSync(new URL("../../.env.local", import.meta.url), "utf8");
    const match = /^DATABASE_URL\s*=\s*"?([^"\n]+)"?/m.exec(text);
    if (match) process.env.DATABASE_URL = match[1];
  } catch {
    // No env file, no database, nothing to check.
  }
  return process.env.DATABASE_URL;
}

const connected = Boolean(databaseUrl());

/* A handle no GitHub login can have and days before the product existed. */
const PREFIX = "tbm.sync.test.";
const DAY = "2019-04-16";
const OLD = "2019-04-01";
const NOW = new Date(`${DAY}T12:00:00.000Z`);

function stream(count: number, salt = "a"): string[] {
  return Array.from({ length: count }, (_, i) => `${salt}${String(i).padStart(63, "0")}`);
}

function day(overrides: Partial<SyncDay> = {}): SyncDay {
  return {
    day: DAY,
    provider: "claude",
    model: "claude-opus-5",
    inputTokens: 5000,
    cachedInputTokens: 200_000,
    cacheWriteTokens: 20_000,
    outputTokens: 1000,
    reasoningTokens: 0,
    costUsd: 5.123456,
    receipts: stream(10),
    ...overrides,
  };
}

function payload(deviceId: string, days: SyncDay[]): SyncPayload {
  return { version: 1, deviceId, sentAt: NOW.toISOString(), days };
}

async function cleanup() {
  // devices, receipts, usage_days and builder_days all cascade from builders.
  await db.delete(builders).where(sql`${builders.handle} like ${`${PREFIX}%`}`);
}

async function seed() {
  const [builder] = await db
    .insert(builders)
    .values({ githubId: `${PREFIX}a`, handle: `${PREFIX}a` })
    .returning({ id: builders.id });
  const ids = await db
    .insert(devices)
    .values(["a", "b", "c"].map((name) => ({ builderId: builder!.id, name, publicKey: `${PREFIX}${name}` })))
    .returning({ id: devices.id, machineId: devices.machineId });
  const device = (index: number, watermarkDay: string | null = null) => ({
    id: ids[index]!.id,
    builderId: builder!.id,
    watermarkDay,
  });
  return { builderId: builder!.id, device, machineOf: (index: number) => ids[index]!.machineId };
}

async function usageRow(deviceId: string, rowDay: string, model = "claude-opus-5") {
  const [row] = await db
    .select()
    .from(usageDays)
    .where(and(eq(usageDays.deviceId, deviceId), eq(usageDays.day, rowDay), eq(usageDays.model, model)));
  return row;
}

async function rolledCost(builderId: string, rowDay: string) {
  const [row] = await db
    .select()
    .from(builderDays)
    .where(and(eq(builderDays.builderId, builderId), eq(builderDays.day, rowDay)));
  return row?.costUsd;
}

describe.skipIf(!connected)("the Drizzle Sync store", () => {
  beforeEach(cleanup);
  afterAll(cleanup);

  it("keeps confirmed evidence out of recounts and refuses replays even on a different device", async () => {
    const { builderId, device } = await seed();
    const a = device(0);
    const b = device(1);
    await applySync(drizzleSyncStore, a, payload(a.id, [day()]), NOW);
    await db.update(usageDays).set({
      trustLevel: "quarantined", quarantineReasons: [{ code: "confirmed_synthetic", message: "reviewed" }],
    }).where(eq(usageDays.deviceId, a.id));
    expect(await restoreRetiredQuarantines(drizzleSyncStore, NOW, builderId)).toBe(0);
    const rows = await drizzleSyncStore.usageRowsForDays(builderId, [DAY]);
    expect(rows).toEqual([]);
    await drizzleSyncStore.putBuilderDays(rollupBuilderDays(builderId, [DAY], rows));
    expect((await drizzleSyncStore.staleBuilderDays()).filter((row) => row.builderId === builderId)).toEqual([]);

    const snapshot = await drizzleResolutionStore.snapshotFor({
      id: builderId, outcomes: [], holdUntil: null,
      params: {
        template: "threshold", scope: { kind: "global" }, period: { start: DAY, end: DAY },
        threshold: { builderId, handle: "test", costUsd: 5 },
      },
    });
    expect(snapshot.builders).toEqual([expect.objectContaining({ builderId, quarantined: false, costUsd: 0, totalTokens: 0 })]);

    const fresh = day({ receipts: stream(12, "b"), model: "different" });
    const blocked = await applySync(drizzleSyncStore, a, payload(a.id, [fresh]), NOW);
    expect(blocked.days[0]?.trustLevel).toBe("quarantined");
    const replay = day({ receipts: stream(10).reverse(), day: OLD, model: "renamed" });
    const mixed = await applySync(drizzleSyncStore, b, payload(b.id, [replay, fresh]), NOW);
    expect(mixed.days.map((row) => row.trustLevel)).toEqual(["quarantined", "verified"]);
    expect(await rolledCost(builderId, OLD)).toBeUndefined();
    expect(await rolledCost(builderId, DAY)).toBe(5.123456);
    expect((await drizzleSyncStore.staleBuilderDays()).filter((row) => row.builderId === builderId)).toEqual([]);
    expect((await usageRow(a.id, DAY))?.trustLevel).toBe("quarantined");
  });

  it("finds each recent row's foreign receipts in one batch, per model", async () => {
    const { builderId, device } = await seed();
    const days = [day(), day({ model: "claude-fable-5-1", receipts: stream(10, "b") })];
    await applySync(drizzleSyncStore, device(0), payload(device(0).id, days), NOW);

    const found = await drizzleSyncStore.foreignReceipts(builderId, device(1).id, [
      ...days,
      // Device A's opus receipts sent under a model A never reported: no owner.
      day({ model: "other" }),
    ]);
    expect(found).toHaveLength(20);
    expect(new Set(found.map((row) => `${row.model}|${row.hash[0]}`))).toEqual(
      new Set(["claude-opus-5|a", "claude-fable-5-1|b"]),
    );

    const second = await applySync(drizzleSyncStore, device(1), payload(device(1).id, days), NOW);
    expect(second.days.map((row) => row.reasons.map((reason) => reason.code))).toEqual([
      ["duplicate_of_device"], ["duplicate_of_device"],
    ]);
    expect(await rolledCost(builderId, DAY)).toBeCloseTo(10.246912, 6);
  });

  it("dedupes an exact copy of an old row stored before fingerprints", async () => {
    const { builderId, device } = await seed();
    await applySync(drizzleSyncStore, device(0), payload(device(0).id, [day({ day: OLD })]), NOW);
    expect((await usageRow(device(0).id, OLD))?.receiptFingerprint).toMatch(/^[a-f0-9]{64}$/);
    await db
      .update(usageDays)
      .set({ receiptFingerprint: null })
      .where(eq(usageDays.deviceId, device(0).id));

    await applySync(drizzleSyncStore, device(1), payload(device(1).id, [
      day({ day: OLD, receipts: stream(10, "c") }),
    ]), NOW);
    await applySync(drizzleSyncStore, device(2), payload(device(2).id, [
      day({ day: OLD, receipts: stream(10, "c"), outputTokens: 1001 }),
    ]), NOW);
    expect((await usageRow(device(1).id, OLD))?.duplicateOfDeviceId).toBe(device(0).id);
    expect((await usageRow(device(2).id, OLD))?.duplicateOfDeviceId).toBeNull();
    expect(await rolledCost(builderId, OLD)).toBeCloseTo(10.246912, 6);
  });

  it("raises and corrects old rows, and never lowers them", async () => {
    const { builderId, device } = await seed();
    const old2 = "2019-04-02";
    await applySync(drizzleSyncStore, device(0), payload(device(0).id, [
      day({ day: OLD }), day({ day: old2 }), day(),
    ]), NOW);
    const again = await applySync(drizzleSyncStore, device(0, DAY), payload(device(0).id, [
      day({ day: OLD, costUsd: 6 }),
      day({ day: old2, receipts: stream(4), outputTokens: 10, costUsd: 1 }),
      day(),
    ]), NOW);
    expect(again.days.map((row) => row.trustLevel)).toEqual(["verified", "verified", "verified"]);
    expect(await usageRow(device(0).id, OLD)).toMatchObject({ trustLevel: "verified", costUsd: 6 });
    expect(await usageRow(device(0).id, old2)).toMatchObject({ costUsd: 5.123456, receiptCount: 10 });
    expect(await rolledCost(builderId, OLD)).toBe(6);
  });

  it("leaves a row an Admin kept out, and only while that is the row's latest decision", async () => {
    const { builderId, device } = await seed();
    const old2 = "2019-04-02";
    await applySync(drizzleSyncStore, device(0), payload(device(0).id, [day({ day: OLD }), day({ day: old2 })]), NOW);
    await db.update(usageDays).set({ trustLevel: "quarantined" }).where(eq(usageDays.deviceId, device(0).id));
    const review = { deviceId: device(0).id, day: OLD, provider: "claude", model: "claude-opus-5", reviewerId: builderId };
    await db.insert(quarantineReviews).values({ ...review, decision: "reported", createdAt: new Date("2019-04-16T08:00:00Z") });
    await db.insert(quarantineReviews).values({ ...review, decision: "keep", createdAt: new Date("2019-04-16T09:00:00Z") });
    // A later decision on another row must not stand in for this one's.
    await db.insert(quarantineReviews).values({ ...review, day: old2, decision: "verified", createdAt: new Date("2019-04-16T09:30:00Z") });

    const stored = await drizzleSyncStore.storedUsage(device(0).id, [OLD, old2]);
    expect(stored.find((row) => row.day === OLD)).toMatchObject({ keptOut: true, duplicateOfDeviceId: null });
    expect(stored.find((row) => row.day === old2)).toMatchObject({ keptOut: false });
    expect(stored[0]!.checkedAt).toBeInstanceOf(Date);
    expect((await drizzleSyncStore.quarantinedUsage()).filter((row) => row.builderId === builderId).map((row) => row.day))
      .toEqual([old2]);
    await applySync(drizzleSyncStore, device(0, DAY), payload(device(0).id, [day({ day: OLD, costUsd: 9 })]), NOW);
    expect(await usageRow(device(0).id, OLD)).toMatchObject({ trustLevel: "quarantined", costUsd: 5.123456 });

    await db.insert(quarantineReviews).values({ ...review, decision: "verified", createdAt: new Date("2019-04-16T10:00:00Z") });
    expect((await drizzleSyncStore.storedUsage(device(0).id, [OLD]))[0]?.keptOut).toBe(false);
  });

  it("counts one machine once across its devices, and twice once they split", async () => {
    const { builderId, device, machineOf } = await seed();
    const machine = machineOf(0);
    await db.update(devices).set({ machineId: machine }).where(eq(devices.id, device(1).id));
    expect(new Set(await drizzleSyncStore.machineMembers(builderId, machine))).toEqual(
      new Set([device(0).id, device(1).id]),
    );

    await applySync(drizzleSyncStore, device(0), payload(device(0).id, [day({ day: OLD })]), NOW);
    const later = new Date(NOW.getTime() + 3_600_000);
    expect(await drizzleSyncStore.machineOf(device(1).id)).toBe(machine);
    await applySync(
      drizzleSyncStore,
      device(1),
      { ...payload(device(1).id, [day({ day: OLD, receipts: stream(10, "b"), costUsd: 6 })]), sentAt: later.toISOString() },
      later,
    );
    expect(await usageRow(device(0).id, OLD)).toMatchObject({
      duplicateOfDeviceId: device(1).id,
      trustLevel: "reported",
      quarantineReasons: [expect.objectContaining({ code: "same_machine" })],
    });
    expect(await usageRow(device(1).id, OLD)).toMatchObject({ duplicateOfDeviceId: null, trustLevel: "verified" });
    expect(await rolledCost(builderId, OLD)).toBe(6);

    const own = "00000000-0000-4000-8000-000000000001";
    await db.update(devices).set({ machineId: own }).where(eq(devices.id, device(1).id));
    expect(await regroupMachines(drizzleSyncStore, builderId, [machine, own], later)).toBe(1);
    expect(await usageRow(device(0).id, OLD)).toMatchObject({
      duplicateOfDeviceId: null, trustLevel: "verified", quarantineReasons: [],
    });
    expect(await rolledCost(builderId, OLD)).toBeCloseTo(11.123456, 6);

    const summary = await devicesWithUsage(builderId);
    expect(summary.map((row) => [row.name, row.firstDay, row.lastDay, row.countedCostUsd])).toEqual([
      ["a", OLD, OLD, 5.123456],
      ["b", OLD, OLD, 6],
      ["c", null, null, 0],
    ]);
  });

  it("puts back rows that only retired checks quarantined, and keeps what an Admin kept out", async () => {
    const { builderId, device } = await seed();
    await applySync(drizzleSyncStore, device(0), payload(device(0).id, [day({ day: OLD }), day()]), NOW);
    await db
      .update(usageDays)
      .set({ trustLevel: "quarantined", quarantineReasons: [{ code: "stale_backfill", message: "old" }] })
      .where(and(eq(usageDays.deviceId, device(0).id), eq(usageDays.day, OLD)));
    await db
      .update(usageDays)
      .set({ trustLevel: "quarantined", quarantineReasons: [{ code: "stale_backfill", message: "old" }] })
      .where(and(eq(usageDays.deviceId, device(0).id), eq(usageDays.day, DAY)));
    await db.insert(quarantineReviews).values({
      deviceId: device(0).id, day: DAY, provider: "claude", model: "claude-opus-5", decision: "keep", reviewerId: builderId,
    });
    await db.update(builderDays).set({ trustLevelMin: "quarantined", costUsd: 0 }).where(eq(builderDays.builderId, builderId));

    // Scoped to this Builder, at the real time, so other rows in the database stay as they are.
    expect(await restoreRetiredQuarantines(drizzleSyncStore, new Date(), builderId)).toBe(1);
    expect(await usageRow(device(0).id, OLD)).toMatchObject({ trustLevel: "verified", quarantineReasons: [] });
    expect(await usageRow(device(0).id, DAY)).toMatchObject({ trustLevel: "quarantined" });
    expect(await rolledCost(builderId, OLD)).toBe(5.123456);
  });

  it("never writes over a row an Admin kept out, nor lets it back in", async () => {
    const { builderId, device } = await seed();
    await applySync(drizzleSyncStore, device(0), payload(device(0).id, [day({ day: OLD })]), NOW);
    const key = and(eq(usageDays.deviceId, device(0).id), eq(usageDays.day, OLD));
    await db.update(usageDays).set({ trustLevel: "quarantined" }).where(key);
    await db.insert(quarantineReviews).values({
      deviceId: device(0).id, day: OLD, provider: "claude", model: "claude-opus-5", decision: "keep", reviewerId: builderId,
    });

    await drizzleSyncStore.putUsageRows([{
      measurement: "legacy", priceVersion: null,
      deviceId: device(0).id, builderId, day: OLD, provider: "claude", model: "claude-opus-5",
      inputTokens: 1, cachedInputTokens: 1, cacheWriteTokens: 1, outputTokens: 1, reasoningTokens: 0, costUsd: 99,
      trustLevel: "verified", quarantineReasons: [], receiptCount: 1, receiptFingerprint: null,
      duplicateOfDeviceId: null, checkedAt: NOW,
    }]);
    await drizzleSyncStore.putVerdicts([{
      deviceId: device(0).id, day: OLD, provider: "claude", model: "claude-opus-5",
      trustLevel: "verified", quarantineReasons: [], duplicateOfDeviceId: null,
    }]);
    expect(await usageRow(device(0).id, OLD)).toMatchObject({ trustLevel: "quarantined", costUsd: 5.123456 });

    // Staying out is still allowed: a kept-out row can become another row's copy.
    await drizzleSyncStore.putVerdicts([{
      deviceId: device(0).id, day: OLD, provider: "claude", model: "claude-opus-5",
      trustLevel: "quarantined", quarantineReasons: [{ code: "same_machine", message: "copy" }], duplicateOfDeviceId: device(1).id,
    }]);
    expect((await usageRow(device(0).id, OLD))?.duplicateOfDeviceId).toBe(device(1).id);
  });

  it("finds Builder-days whose totals do not match their counted rows", async () => {
    const { builderId, device } = await seed();
    const old2 = "2019-04-02";
    await applySync(drizzleSyncStore, device(0), payload(device(0).id, [day({ day: OLD }), day({ day: old2 }), day()]), NOW);
    await db.update(builderDays).set({ costUsd: 1 }).where(and(eq(builderDays.builderId, builderId), eq(builderDays.day, OLD)));
    await db.delete(builderDays).where(and(eq(builderDays.builderId, builderId), eq(builderDays.day, old2)));

    const stale = (await drizzleSyncStore.staleBuilderDays()).filter((row) => row.builderId === builderId);
    expect(stale.map((row) => row.day).sort()).toEqual([OLD, old2]);
  });

  it("names Builders whose quarantined day no counted row holds back, and not one an Admin kept out", async () => {
    const { builderId, device } = await seed();
    await applySync(drizzleSyncStore, device(0), payload(device(0).id, [day({ day: OLD })]), NOW);
    await db.update(builderDays).set({ trustLevelMin: "quarantined" }).where(eq(builderDays.builderId, builderId));
    expect(await drizzleSyncStore.buildersWithStaleQuarantinedDays(builderId)).toEqual([builderId]);

    await db
      .update(usageDays)
      .set({ trustLevel: "quarantined" })
      .where(and(eq(usageDays.deviceId, device(0).id), eq(usageDays.day, OLD)));
    expect(await drizzleSyncStore.buildersWithStaleQuarantinedDays(builderId)).toEqual([]);
  });
});

describe.skipIf(!connected)("production measurement and storage", () => {
  const identities: string[] = [];
  beforeEach(() => { vi.stubEnv("AUTH_SECRET", "test-only-signing-secret-for-the-route"); });
  afterEach(() => { vi.unstubAllEnvs(); });
  function observed(overrides: Partial<SyncDay> = {}): SyncDay {
    const hash = randomBytes(32).toString("hex");
    identities.push(hash);
    return day({ ...overrides, turns: [{ hash, inputTokens: 100, cachedInputTokens: 100000,
      cacheWriteTokens: 10000, outputTokens: 500, reasoningTokens: 0 }] });
  }
  beforeEach(cleanup);
  afterAll(async () => {
    await cleanup();
    if (identities.length) await db.delete(runtimeTurns).where(inArray(runtimeTurns.hash, identities));
  });

  it("uses the signed route, refuses a v1 downgrade and stores only confirmed counters at server prices", async () => {
    const { builderId, device } = await seed();
    const keys = await generateDeviceKeyPair();
    const { id } = device(0);
    await db.update(devices).set({ publicKey: keys.publicKey }).where(eq(devices.id, id));
    vi.stubEnv("AUTH_SECRET", "test-only-signing-secret-for-the-route");
    vi.stubEnv("TBM_PROVIDER_BINDINGS", "");
    try {
      const token = await issueDeviceToken(id);
      const utcDay = new Date().toISOString().slice(0, 10);
      const row = observed({ day: utcDay, costUsd: 999999 });
      const plain = { ...row, turns: undefined, costUsd: 4 };
      const send = async (version: 1 | 2, rows: SyncDay[], tamper = false) => {
        const signed = await createSignedSync(keys.privateKey, { version, deviceId: id, sentAt: new Date().toISOString(), days: rows });
        if (tamper) signed.payload.days[0]!.costUsd++;
        return POST(new Request("https://example.test/api/sync", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, [SYNC_TRIGGER_HEADER]: "manual" },
          body: JSON.stringify(signed),
        }));
      };
      expect((await send(1, [plain])).status).toBe(426);
      expect((await send(2, [{ ...row }], true)).status).toBe(401);
      const unsupported = await send(2, [plain]);
      expect((await unsupported.json()).days[0]).toMatchObject({ costUsd: 0, reasons: [{ code: "evidence_required" }] });
      expect(await usageRow(id, utcDay)).toBeUndefined();
      const [contact] = await db.select().from(devices).where(eq(devices.id, id));
      expect(contact?.lastSyncAt).toBeInstanceOf(Date);
      expect(contact?.lastSyncedDay).toBeNull();
      const price = priceUsage({ ...row, ...row.turns![0]! });
      for (let i = 0; i < 2; i++) {
        const result = await send(2, [row]);
        expect(result.status).toBe(200);
        expect((await result.json()).days[0]).toMatchObject({ measurement: "runtime", trustLevel: "verified", costUsd: price });
      }
      expect(await usageRow(id, utcDay)).toMatchObject({
        measurement: "runtime", priceVersion: PRICE_VERSION, costUsd: price, inputTokens: 100, outputTokens: 500,
      });
      expect(await rolledCost(builderId, utcDay)).toBe(price);
      const edited = { ...row, turns: [{ ...row.turns![0]!, inputTokens: 101 }] };
      expect((await (await send(2, [edited])).json()).days[0].reasons[0].code).toBe("turn_conflict");
      await send(2, [plain]);
      expect(await rolledCost(builderId, utcDay)).toBe(price);
      // A late refusal from a concurrent request cannot reset a successful cursor.
      await measuredStore.advanceWatermark(id, null, NOW);
      const [latest] = await db.select().from(devices).where(eq(devices.id, id));
      expect(latest?.lastSyncedDay).toBe(utcDay);
      expect(latest?.lastSyncAt!.getTime()).toBeGreaterThanOrEqual(contact!.lastSyncAt!.getTime());
    } finally { vi.unstubAllEnvs(); }
  });

  it("checks the receipt stream against full history while pricing just the observed subset", async () => {
    const { device, builderId } = await seed();
    const a = device(0);
    const row = observed({ receipts: stream(800) });
    const answer = await applySync(measuredStore, a, { ...payload(a.id, [row]), version: 2 }, NOW);
    expect(answer.days[0]).toMatchObject({ measurement: "runtime", trustLevel: "verified", reasons: [] });
    expect(await usageRow(a.id, DAY)).toMatchObject({ outputTokens: 500, receiptCount: 800, trustLevel: "verified" });
    expect(await rolledCost(builderId, DAY)).toBe(priceUsage({ ...row, ...row.turns![0]! }));
  });

  /** A day of `count` turns cut into three parts in hash order, with the price of all of them. */
  function dayInParts(count = 9) {
    const turns = Array.from({ length: count }, (_, i) => ({ hash: randomBytes(32).toString("hex"), inputTokens: 100 + i,
      cachedInputTokens: 1000, cacheWriteTokens: 100, outputTokens: 50 + i, reasoningTokens: 0 }))
      .sort((a, b) => (a.hash < b.hash ? -1 : 1));
    identities.push(...turns.map((turn) => turn.hash));
    const row = day({ receipts: stream(800) });
    const sum = (key: "inputTokens" | "cachedInputTokens" | "cacheWriteTokens" | "outputTokens") => turns.reduce((n, turn) => n + turn[key], 0);
    const total = priceUsage({ ...row, inputTokens: sum("inputTokens"), cachedInputTokens: sum("cachedInputTokens"),
      cacheWriteTokens: sum("cacheWriteTokens"), outputTokens: sum("outputTokens") });
    const size = Math.ceil(count / 3);
    return { row, turns, total, parts: [0, 1, 2].map((i) => turns.slice(i * size, (i + 1) * size)) };
  }

  it("adds up a day in parts, whether one is repeated, arrives twice at once or starts over", async () => {
    const { device, builderId } = await seed();
    const a = device(0);
    const { row, parts, total, turns } = dayInParts();
    const send = async (part: SyncDay["turns"], continues?: string) => (await applySync(measuredStore, a, {
      ...payload(a.id, [{ ...row, turns: part, ...(continues && { continues }) }]), version: 2 }, NOW)).days[0]!;

    const first = await send(parts[0]);
    const afterFirst = await rolledCost(builderId, DAY);
    expect(afterFirst).toBe(first.costUsd);
    const [second, again] = await Promise.all([send(parts[1], first.continues), send(parts[1], first.continues)]);
    expect(again.costUsd).toBe(second.costUsd);
    // The last part and a late copy of the second land together. The larger sum stays.
    const [last] = await Promise.all([send(parts[2], second.continues), send(parts[1], first.continues)]);
    expect(last.costUsd).toBe(total);
    expect(await rolledCost(builderId, DAY)).toBe(total);

    // The next sync broke off after its first part: the day keeps its score.
    const restart = await send(parts[0]);
    expect(restart).toMatchObject({ costUsd: total, trustLevel: "verified" });
    expect(restart.continues).toBeTruthy();
    expect(await rolledCost(builderId, DAY)).toBe(total);

    // And finishing it counts nothing a second time.
    const resumed = await send(parts[1], restart.continues);
    await send(parts[2], resumed.continues);
    expect(await rolledCost(builderId, DAY)).toBe(total);
    expect(await usageRow(a.id, DAY)).toMatchObject({ outputTokens: turns.reduce((n, turn) => n + turn.outputTokens, 0) });
  });

  it("stores the receipts of a day that grew, so another device cannot count it again", async () => {
    const { device, builderId } = await seed();
    const [a, b] = [device(0), device(1)];
    const { row, parts, turns } = dayInParts();
    const chain = async (day: SyncDay) => {
      let note: string | undefined;
      for (const part of parts) {
        note = (await applySync(measuredStore, a, { ...payload(a.id, [{ ...day, turns: part, ...(note && { continues: note }) }]),
          version: 2 }, NOW)).days[0]!.continues;
      }
    };
    await chain({ ...row, receipts: stream(20) });
    parts[2]!.push({ ...turns[0]!, hash: "f".repeat(8) + randomBytes(28).toString("hex") });
    identities.push(parts[2]!.at(-1)!.hash);
    await chain({ ...row, receipts: stream(30) });
    const total = await rolledCost(builderId, DAY);
    expect(await usageRow(a.id, DAY)).toMatchObject({ receiptCount: 30 });

    // The same work read from another source: the same receipts under other turn hashes.
    const again = turns.map((turn) => ({ ...turn, hash: randomBytes(32).toString("hex") }));
    identities.push(...again.map((turn) => turn.hash));
    const copy = await applySync(measuredStore, b, { ...payload(b.id, [{ ...row, receipts: stream(30), turns: again }]), version: 2 }, NOW);
    expect(copy.days[0]).toMatchObject({ costUsd: 0 });
    expect(await rolledCost(builderId, DAY)).toBe(total);
  });

  it("keeps an older collector's single upload working next to parts", async () => {
    const { device, builderId } = await seed();
    const a = device(0);
    const { row, turns, total } = dayInParts();
    const answer = await applySync(measuredStore, a, { ...payload(a.id, [{ ...row, turns }]), version: 2 }, NOW);
    expect(answer.days[0]).toMatchObject({ costUsd: total, measurement: "runtime" });
    await applySync(measuredStore, a, { ...payload(a.id, [{ ...row, turns: turns.slice(0, 2) }]), version: 2 }, NOW);
    expect(await rolledCost(builderId, DAY)).toBe(total);
  });

  it("leaves a day alone once its claims have expired", async () => {
    const { device, builderId } = await seed();
    const a = device(0);
    const { row, parts, total } = dayInParts();
    let note: string | undefined;
    for (const part of parts) {
      note = (await applySync(measuredStore, a, { ...payload(a.id, [{ ...row, turns: part, ...(note && { continues: note }) }]),
        version: 2 }, NOW)).days[0]!.continues;
    }
    await db.delete(runtimeTurns).where(inArray(runtimeTurns.hash, identities));
    const later = new Date(NOW.getTime() + 8 * 86_400_000);
    const answer = await applySync(measuredStore, a, { ...payload(a.id, [{ ...row, turns: parts[0] }]), version: 2 }, later);
    expect(answer.days[0]).toMatchObject({ reasons: [{ code: "evidence_window" }] });
    expect(await rolledCost(builderId, DAY)).toBe(total);
  });

  it("allows only one concurrent claimant even on different accounts", async () => {
    const { device } = await seed();
    const [b] = await db.insert(builders).values({ handle: PREFIX + "z", githubId: PREFIX + "z" }).returning();
    const [d] = await db.insert(devices).values({ builderId: b!.id, publicKey: PREFIX + "z", name: "z" }).returning();
    const row = observed();
    const uploads = [device(0), { id: d!.id, builderId: b!.id, watermarkDay: null }];
    const results = await Promise.all(uploads.map((u) =>
      applySync(measuredStore, u, { ...payload(u.id, [row]), version: 2 }, NOW)));
    expect(results.map((r) => r.days[0]!.trustLevel).sort()).toEqual(["quarantined", "verified"]);
    const costs = await Promise.all(uploads.map((u) => rolledCost(u.builderId, DAY)));
    expect(costs.filter((c) => c !== undefined)).toEqual([priceUsage({ ...row, ...row.turns![0]! })]);
  });

  it("keeps historical credit, protects provider verdicts and separates a missing signal from cheating", async () => {
    const { device, builderId } = await seed();
    const a = device(0);
    const previous = day({ day: "2019-04-15", costUsd: 1.25 });
    await applySync(drizzleSyncStore, a, payload(a.id, [previous]), NOW);
    const sync = (row: SyncDay) => applySync(measuredStore, a, { ...payload(a.id, [row]), version: 2 }, NOW);
    await sync(observed({ day: previous.day }));
    expect(await usageRow(a.id, previous.day)).toMatchObject({ measurement: "legacy", costUsd: 1.25 });
    const row = observed();
    await sync(row);
    await db.update(usageDays).set({ measurement: "provider" }).where(and(eq(usageDays.deviceId, a.id), eq(usageDays.day, DAY)));
    const richer = observed();
    richer.turns![0]!.outputTokens++;
    const kept = await sync(richer);
    expect(kept.days[0]?.measurement).toBe("provider");
    expect(await rolledCost(builderId, DAY)).toBe(priceUsage({ ...row, ...row.turns![0]! }));
    expect(await measuredStore.quarantinedUsage(builderId)).toHaveLength(0);
  });
});
