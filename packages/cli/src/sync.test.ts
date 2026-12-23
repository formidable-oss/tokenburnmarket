import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_RUNTIME_TURNS, verifySyncBody } from "@tokenburnmarket/core";
import { generateDeviceKeyPair } from "@tokenburnmarket/core/signing";
import { beforeAll, describe, expect, it } from "vitest";
import type { UsageAggregate } from "./ccusage";
import { writeConfig, type DeviceConfig } from "./config";
import { liveFingerprints, saveFingerprints } from "./live-usage";
import { MAX_DAY_PARTS, msUntilScheduledSync, pageDays, splitTurns, sync, type SyncOptions } from "./sync";

const NOW = new Date("2026-08-22T18:00:00.000Z");

// Nothing here may spawn the real meter. A command that cannot exist makes
// any un-injected read fail loudly instead of quietly running ccusage.
const ENV = { TBM_CCUSAGE: "/nonexistent/ccusage" };

let keys: { publicKey: string; privateKey: string };
beforeAll(async () => {
  keys = await generateDeviceKeyPair();
});

function freshConfig(extra: Partial<DeviceConfig> = {}): { config: DeviceConfig; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "tbm-sync-"));
  const config: DeviceConfig = {
    serverUrl: "https://example.test",
    deviceId: "5b0d0f4a-4a6c-4a5e-9f2e-0f0e6b7a1c2d",
    deviceName: "workbench",
    handle: "ada",
    deviceToken: "token",
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    connectedAt: "2026-08-01T00:00:00.000Z",
    ...extra,
  };
  const path = join(dir, "config.json");
  writeConfig(config, path);
  return { config, path };
}

const ONE_DAY: UsageAggregate[] = [
  {
    day: "2026-08-22",
    provider: "claude",
    model: "claude-sonnet-5",
    inputTokens: 1000,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 200,
    reasoningTokens: 0,
    costUsd: 1.25,
  },
];

/** A server that accepts everything and moves the watermark to the day it got. */
function acceptingServer(): { fetch: typeof fetch; calls: number } {
  const state = { calls: 0 };
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    state.calls += 1;
    const body = JSON.parse(String(init?.body)) as { payload: { days: { day: string }[] } };
    return new Response(
      JSON.stringify({
        days: body.payload.days.map((day) => ({ ...day, trustLevel: "verified", reasons: [] })),
        nextWatermark: body.payload.days.at(-1)?.day ?? null,
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  return {
    fetch: fetchImpl,
    get calls() {
      return state.calls;
    },
  };
}

describe("scheduled syncs", () => {
  /** Four minutes into the 18:00 slot. */
  const IN_SLOT = new Date("2026-08-22T18:04:00.000Z");

  function headerServer(): { fetch: typeof fetch; triggers: (string | null)[] } {
    const triggers: (string | null)[] = [];
    const accepting = acceptingServer();
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      triggers.push(new Headers(init?.headers).get("x-sync-trigger"));
      return accepting.fetch(input, init);
    }) as typeof fetch;
    return { fetch: fetchImpl, triggers };
  }

  async function scheduled(path: string, now: Date, server: { fetch: typeof fetch }) {
    let reads = 0;
    const lines: string[] = [];
    const code = await sync({
      configPath: path,
      now: () => now,
      env: ENV,
      home: tmpdir(),
      scheduled: true,
      readUsage: async () => {
        reads += 1;
        return ONE_DAY;
      },
      fetch: server.fetch,
      log: (line) => lines.push(line),
    });
    return { code, reads, lines };
  }

  it("skips when this slot already has a sync", async () => {
    const { path } = freshConfig({
      lastSyncedAt: new Date(IN_SLOT.getTime() - 2 * 60_000).toISOString(),
    });
    const server = headerServer();
    const { code, reads, lines } = await scheduled(path, IN_SLOT, server);

    expect(code).toBe(0);
    expect(reads).toBe(0);
    expect(server.triggers).toEqual([]);
    expect(lines.join("\n")).toMatch(/2 minutes ago/);
  });

  it("syncs once a slot opens, and says it was scheduled", async () => {
    const { path } = freshConfig({
      lastSyncedAt: new Date(IN_SLOT.getTime() - 10 * 60_000).toISOString(),
    });
    const server = headerServer();
    const { code } = await scheduled(path, IN_SLOT, server);

    expect(code).toBe(0);
    expect(server.triggers).toEqual(["scheduled"]);
  });

  it("waits outside a slot window without reading anything", async () => {
    const { path } = freshConfig();
    const server = headerServer();
    const { reads, lines } = await scheduled(path, new Date("2026-08-22T18:30:00.000Z"), server);

    expect(reads).toBe(0);
    expect(server.triggers).toEqual([]);
    expect(lines.join("\n")).toContain("00:00 UTC");
  });

  it("never holds back a sync someone ran by hand", async () => {
    const { path } = freshConfig({ lastSyncedAt: NOW.toISOString() });
    const server = headerServer();

    await sync({
      configPath: path,
      now: () => new Date("2026-08-22T18:30:00.000Z"),
      env: ENV,
      home: tmpdir(),
      readUsage: async () => ONE_DAY,
      fetch: server.fetch,
      log: () => {},
    });

    expect(server.triggers).toEqual(["manual"]);
  });

  it("aims for the next slot start plus a spread inside its window", () => {
    expect(msUntilScheduledSync(new Date("2026-08-22T17:00:00.000Z"), () => 0)).toBe(3_600_000);
    expect(msUntilScheduledSync(new Date("2026-08-22T17:00:00.000Z"), () => 0.999)).toBeLessThan(
      3_600_000 + 5 * 60_000,
    );
  });
});

describe("what a sync records", () => {
  it("does not upload expired identifiers even when an older start is requested", async () => {
    const { path } = freshConfig({ lastSyncedDay: "2026-08-22" });
    const server = acceptingServer();
    const requests: { payload: { reviewHistory?: boolean; days: { day: string }[] } }[] = [];
    const code = await sync({
      configPath: path, now: () => NOW, env: ENV, home: tmpdir(), sinceDays: 30,
      readUsage: async (options) => {
        expect(options?.since).toBe("2026-08-16");
        return [{ ...ONE_DAY[0]!, day: "2026-07-24" }, ...ONE_DAY];
      },
      fetch: async (input, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return server.fetch(input, init);
      },
      log: () => {},
    });
    expect(code).toBe(0);
    expect(requests[0]!.payload).toMatchObject({ version: 2, days: [{ day: "2026-08-22" }] });
    expect(requests[0]!.payload).not.toHaveProperty("reviewHistory");
  });

  it("keeps --all uploads within replay protection", async () => {
    const { path } = freshConfig({ lastSyncedDay: "2026-08-22" });
    const server = acceptingServer();
    const asked: (string | undefined)[] = [];
    const lines: string[] = [];
    expect(await sync({
      configPath: path, now: () => NOW, env: ENV, home: tmpdir(), all: true,
      readUsage: async ({ since } = {}) => {
        asked.push(since);
        return ONE_DAY;
      },
      fetch: server.fetch,
      log: (line) => lines.push(line),
    })).toBe(0);
    expect(asked).toEqual(["2026-08-16"]);
    expect(lines).toContain("Only usage since 2026-08-16 UTC is eligible for new scoring. Earlier history is preserved.");
  });

  it("stores when it synced alongside the watermark", async () => {
    const { path } = freshConfig();
    const server = acceptingServer();

    await sync({
      configPath: path,
      now: () => NOW,
      env: ENV,
      home: tmpdir(),
      readUsage: async () => ONE_DAY,
      fetch: server.fetch,
      log: () => {},
    });

    const stored = JSON.parse(readFileSync(path, "utf8")) as DeviceConfig;
    expect(stored.lastSyncedAt).toBe(NOW.toISOString());
    expect(stored.lastSyncedDay).toBe("2026-08-22");
  });

  it("skips a row the server would refuse and sends the rest", async () => {
    const { path } = freshConfig();
    const server = acceptingServer();
    const sent: { day: string; model: string }[][] = [];
    const lines: string[] = [];
    const code = await sync({
      configPath: path, now: () => NOW, env: ENV, home: tmpdir(),
      readUsage: async () => [{ ...ONE_DAY[0]!, model: "runaway", costUsd: 2_000_000 }, ...ONE_DAY],
      fetch: async (input, init) => {
        sent.push((JSON.parse(String(init?.body)) as { payload: { days: { day: string; model: string }[] } }).payload.days);
        return server.fetch(input, init);
      },
      log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(sent.flat().map((row) => row.model)).toEqual(["claude-sonnet-5"]);
    expect(lines).toContain("Skipping 1 row the server would refuse:");
    expect(lines.some((line) => line.startsWith("  2026-08-22 claude runaway:"))).toBe(true);
  });

  it("keeps --since within receipt retention once the device has synced", async () => {
    const { path } = freshConfig({ lastSyncedDay: "2026-08-22" });
    const server = acceptingServer();
    const asked: (string | undefined)[] = [];

    await sync({
      configPath: path,
      now: () => NOW,
      env: ENV,
      home: tmpdir(),
      sinceDays: 120,
      readUsage: async ({ since } = {}) => {
        asked.push(since);
        return ONE_DAY;
      },
      fetch: server.fetch,
      log: () => {},
    });

    expect(asked).toEqual(["2026-08-16"]);
  });

  it("records nothing on a dry run", async () => {
    const { path } = freshConfig();
    const server = acceptingServer();

    await sync({
      configPath: path,
      now: () => NOW,
      env: ENV,
      home: tmpdir(),
      dryRun: true,
      readUsage: async () => ONE_DAY,
      fetch: server.fetch,
      log: () => {},
    });

    const stored = JSON.parse(readFileSync(path, "utf8")) as DeviceConfig;
    expect(stored.lastSyncedAt).toBeUndefined();
    expect(server.calls).toBe(0);
  });
});

describe("paging", () => {
  const THREE_DAYS: UsageAggregate[] = ["2026-08-20", "2026-08-21", "2026-08-22"].map((day) => ({
    ...ONE_DAY[0]!,
    day,
  }));

  /** Records every page it is sent, and moves the watermark like the real server. */
  function pagingServer() {
    const pages: { days: string[]; sentAt: string }[] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        payload: { sentAt: string; days: { day: string }[] };
      };
      pages.push({ days: body.payload.days.map((d) => d.day), sentAt: body.payload.sentAt });
      return Response.json({
        days: body.payload.days.map((day) => ({ ...day, trustLevel: "verified", reasons: [] })),
        nextWatermark: body.payload.days.at(-1)!.day,
      });
    }) as typeof fetch;
    return { fetch: fetchImpl, pages };
  }

  it("sends a day again while its model has no price, even when later pages pass", async () => {
    const { path } = freshConfig();
    const days = ["2026-08-17", "2026-08-21", "2026-08-22"].map((day) => ({ ...ONE_DAY[0]!, day }));
    const windows: (string | undefined)[] = [];
    let priced = false;
    const run = () => sync({
      configPath: path, now: () => NOW, env: ENV, home: tmpdir(), maxPayloadBytes: 1,
      readUsage: async (options) => { windows.push(options?.since); return days; },
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const [day] = (JSON.parse(String(init?.body)) as { payload: { days: { day: string }[] } }).payload.days;
        const refused = !priced && day!.day === "2026-08-17";
        return Response.json({
          days: [{ ...day, trustLevel: refused ? "quarantined" : "verified",
            reasons: refused ? [{ code: "unknown_price", message: "No price." }] : [] }],
          nextWatermark: refused ? null : day!.day,
        });
      }) as typeof fetch,
      log: () => {},
    });
    const watermark = () => (JSON.parse(readFileSync(path, "utf8")) as DeviceConfig).lastSyncedDay;

    await run();
    expect(watermark()).toBe("2026-08-19");
    priced = true;
    await run();
    expect(windows[1]).toBe("2026-08-17");
    expect(watermark()).toBe("2026-08-22");
  });

  it("splits an upload that would not fit into ascending pages", async () => {
    const { path } = freshConfig();
    const server = pagingServer();
    const lines: string[] = [];
    const onePage = JSON.stringify({
      version: 1,
      deviceId: "5b0d0f4a-4a6c-4a5e-9f2e-0f0e6b7a1c2d",
      sentAt: NOW.toISOString(),
      days: [{ ...THREE_DAYS[0]!, receipts: [] }],
    }).length;

    const code = await sync({
      configPath: path,
      now: () => NOW,
      env: ENV,
      home: tmpdir(),
      // Room for one day and a bit, never two.
      maxPayloadBytes: Math.floor(onePage * 1.5),
      readUsage: async () => THREE_DAYS,
      fetch: server.fetch,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(0);
    expect(server.pages.map((page) => page.days)).toEqual([
      ["2026-08-20"],
      ["2026-08-21"],
      ["2026-08-22"],
    ]);
    const stored = JSON.parse(readFileSync(path, "utf8")) as DeviceConfig;
    expect(stored.lastSyncedDay).toBe("2026-08-22");
    expect(lines).toContain("Uploading in 3 parts.");
    // One summary for the whole sync, not one per page.
    expect(lines.filter((line) => / receipts\. @/.test(line))).toEqual([
      "3 rows, $3.75, 0 receipts. @ada",
    ]);
  });

  it("stamps each part when it goes up, so a long upload stays inside the clock window", async () => {
    const { path } = freshConfig();
    const server = pagingServer();
    const onePage = JSON.stringify({
      version: 1,
      deviceId: "5b0d0f4a-4a6c-4a5e-9f2e-0f0e6b7a1c2d",
      sentAt: NOW.toISOString(),
      days: [{ ...THREE_DAYS[0]!, receipts: [] }],
    }).length;
    // Each part takes 11 minutes, longer than the server's 10-minute skew window.
    let clock = NOW.getTime();
    const sentAt: string[] = [];
    const slow = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sentAt.push(new Date(clock).toISOString());
      const response = await server.fetch(input, init);
      clock += 11 * 60_000;
      return response;
    }) as typeof fetch;

    const code = await sync({
      configPath: path, now: () => new Date(clock), env: ENV, home: tmpdir(),
      maxPayloadBytes: Math.floor(onePage * 1.5),
      readUsage: async () => THREE_DAYS,
      fetch: slow,
      log: () => {},
    });

    expect(code).toBe(0);
    expect(server.pages.map((page) => page.sentAt)).toEqual(sentAt);
  });

  it.each([
    [400, ["2026-08-20", "2026-08-21", "2026-08-22"], 1],
    [403, ["2026-08-20"], null],
  ] as const)("after a %i on the first part, sends %j", async (status, sent, code) => {
    const { path } = freshConfig();
    const server = pagingServer();
    const lines: string[] = [];
    const onePage = JSON.stringify({
      version: 1,
      deviceId: "5b0d0f4a-4a6c-4a5e-9f2e-0f0e6b7a1c2d",
      sentAt: NOW.toISOString(),
      days: [{ ...THREE_DAYS[0]!, receipts: [] }],
    }).length;
    const refusing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await server.fetch(input, init);
      return server.pages.length === 1 ? new Response("no", { status }) : response;
    }) as typeof fetch;

    const run = sync({
      configPath: path, now: () => NOW, env: ENV, home: tmpdir(),
      maxPayloadBytes: Math.floor(onePage * 1.5),
      readUsage: async () => THREE_DAYS,
      fetch: refusing,
      log: (line) => lines.push(line),
    });

    if (code === null) {
      await expect(run).rejects.toThrow(`Sync was refused with ${status}.`);
    } else {
      expect(await run).toBe(code);
      expect(lines).toContain("The server refused 1 part. Run the same command again to retry:");
      // Held before the refused day, so the next plain sync sends it again.
      const stored = JSON.parse(readFileSync(path, "utf8")) as DeviceConfig;
      expect(stored.lastSyncedDay).toBeNull();
    }
    expect(server.pages.map((page) => page.days[0])).toEqual(sent);
  });

  it("sends everything in one request when it fits", async () => {
    const { path } = freshConfig();
    const server = pagingServer();

    await sync({
      configPath: path,
      now: () => NOW,
      env: ENV,
      home: tmpdir(),
      readUsage: async () => THREE_DAYS,
      fetch: server.fetch,
      log: () => {},
    });

    expect(server.pages).toHaveLength(1);
    expect(server.pages[0]!.days).toEqual(["2026-08-20", "2026-08-21", "2026-08-22"]);
  });

  it("keeps every request within the sync row limit", () => {
    const rows = Array.from({ length: 401 }, (_, index) => ({
      ...THREE_DAYS[0]!,
      model: `model-${index}`,
      receipts: [],
    }));

    expect(pageDays(rows, Number.POSITIVE_INFINITY).map((page) => page.length)).toEqual([400, 1]);
  });
});

describe("runtime sync", () => {
  const turn = { hash: "d".repeat(64), inputTokens: 100, cachedInputTokens: 0,
    cacheWriteTokens: 0, outputTokens: 50, reasoningTokens: 0 };
  const key = "2026-08-22 claude claude-sonnet-5";

  it("uploads a signed observation only for matching history and prints the server value", async () => {
    const { path } = freshConfig();
    const lines: string[] = [];
    const result = await sync({
      configPath: path, now: () => NOW, env: ENV, home: tmpdir(),
      collectUsage: async () => ({
        aggregates: ONE_DAY, receipts: new Map([[key, new Set(["a".repeat(64)])]]),
      }),
      readTurns: () => new Map([[key, [turn]], ["2026-08-21 claude claude-sonnet-5", [{ ...turn, hash: "e".repeat(64) }]]]),
      fetch: async (_url, init) => {
        const signed = JSON.parse(String(init?.body));
        const verified = await verifySyncBody(keys.publicKey, signed);
        expect(verified.ok).toBe(true);
        expect(signed.payload.version).toBe(2);
        expect(signed.payload.days).toEqual([{ ...ONE_DAY[0], receipts: ["a".repeat(64)], turns: [turn] }]);
        return Response.json({ days: [{ ...ONE_DAY[0], costUsd: 0.53, trustLevel: "verified", measurement: "runtime", reasons: [] }],
          nextWatermark: ONE_DAY[0]!.day });
      },
      log: (line) => lines.push(line),
    });
    expect(result).toBe(0);
    expect(lines.join("\n")).toContain("runtime");
    expect(lines.at(-1)).toContain("$0.53");
    expect(lines.join("\n")).not.toContain("$1.25");
  });

  it("uploads responses recorded live when T3 Code saw less of the day", async () => {
    const { path } = freshConfig();
    const attributes = Object.entries({ "event.name": "api_request", request_id: "req_1",
      model: "claude-sonnet-5", "event.timestamp": "2026-08-22T10:00:00.010Z", input_tokens: "1000", output_tokens: "200" })
      .map(([name, stringValue]) => ({ key: name, value: { stringValue } }));
    saveFingerprints(dirname(path), liveFingerprints({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes }] }] }] }), NOW);
    let turns: unknown;
    await sync({
      configPath: path, now: () => NOW, env: ENV, home: tmpdir(), log: () => {},
      collectUsage: async (options) => {
        options?.onCall?.({ provider: "claude", day: "2026-08-22", at: Date.parse("2026-08-22T10:00:00.000Z"),
          model: "claude-sonnet-5", nativeModel: "claude-sonnet-5", source: "req_1", id: "req_1",
          counters: { inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 200, reasoningTokens: 0 } });
        return { aggregates: ONE_DAY, receipts: new Map([[key, new Set(["a".repeat(64)])]]) };
      },
      readTurns: () => new Map([[key, [turn]]]),
      fetch: async (_url, init) => {
        turns = JSON.parse(String(init?.body)).payload.days[0].turns;
        return Response.json({ days: [], nextWatermark: null });
      },
    });
    expect(turns).toEqual([{ hash: expect.stringMatching(/^[0-9a-f]{64}$/), inputTokens: 1000, cachedInputTokens: 0,
      cacheWriteTokens: 0, outputTokens: 200, reasoningTokens: 0 }]);
  });

  it("keeps the largest records when a day has more than one upload can carry", async () => {
    const small = Array.from({ length: MAX_RUNTIME_TURNS }, (_, i) =>
      ({ ...turn, hash: i.toString(16).padStart(64, "0"), inputTokens: 1, outputTokens: 1 }));
    const large = { ...turn, hash: "f".repeat(64) };
    let turns: { hash: string }[] = [];
    await sync({
      configPath: freshConfig().path, now: () => NOW, env: ENV, home: tmpdir(), log: () => {},
      collectUsage: async () => ({ aggregates: ONE_DAY, receipts: new Map([[key, new Set(["a".repeat(64)])]]) }),
      readTurns: () => new Map([[key, [...small, large]]]),
      fetch: async (_url, init) => {
        turns = JSON.parse(String(init?.body)).payload.days[0].turns;
        return Response.json({ days: [], nextWatermark: null });
      },
    });
    expect(turns).toHaveLength(MAX_RUNTIME_TURNS);
    expect(turns.some(({ hash }) => hash === large.hash)).toBe(true);
  });

  describe("a day that does not fit in one upload", () => {
    const today = "2026-08-22";
    const size = 30;
    const many = Array.from({ length: size }, (_, i) =>
      ({ ...turn, hash: (size - i).toString(16).padStart(64, "0"), inputTokens: i === 3 ? 900 : 100, outputTokens: 1 }));
    // Room for 15 records in each part, and a few more in the first upload.
    const maxPayloadBytes = Buffer.byteLength(JSON.stringify({ ...ONE_DAY[0], receipts: ["a".repeat(64)], turns: [] }))
      + 2_048 + 15 * (Buffer.byteLength(JSON.stringify(many[3])) + 1);
    type Row = { day: string; provider: string; model: string; turns?: { hash: string }[]; continues?: string };
    const scored = (row: Row, costUsd: number, continues?: string) => ({ day: row.day, provider: row.provider, model: row.model,
      costUsd, trustLevel: "verified", measurement: "runtime", reasons: [], continues });
    const answer = (...days: object[]) => Response.json({ days, nextWatermark: today });

    async function run(reply: (request: number, rows: Row[]) => Response, options: Partial<SyncOptions> = {}, days = [today],
      { path } = freshConfig()) {
      const lines: string[] = [];
      const requests: Row[][] = [];
      const code = await sync({
        configPath: path, now: () => NOW, env: ENV, home: tmpdir(), log: (line) => lines.push(line), maxPayloadBytes,
        collectUsage: async () => ({
          aggregates: days.map((day) => ({ ...ONE_DAY[0]!, day })),
          receipts: new Map(days.map((day, i) => [`${day} claude claude-sonnet-5`, new Set([String(i).padStart(64, "a")])])),
        }),
        readTurns: () => new Map(days.map((day) => [`${day} claude claude-sonnet-5`, many])),
        fetch: async (_url, init) => {
          const signed = JSON.parse(String(init?.body));
          expect((await verifySyncBody(keys.publicKey, signed)).ok).toBe(true);
          requests.push(signed.payload.days);
          return reply(requests.length, signed.payload.days);
        },
        ...options,
      });
      return { code, lines, text: lines.join("\n"), requests, watermark: JSON.parse(readFileSync(path, "utf8")).lastSyncedDay };
    }

    it("sends the largest records first, then every record once in hash order", async () => {
      const { code, requests, lines } = await run((n, [row]) => answer(scored(row!, n, `note-${n}`)));
      const [first, ...rest] = requests.map(([row]) => row!);
      expect(first!.turns!.length).toBeLessThan(size);
      expect(first!.turns!.some(({ hash }) => hash === many[3]!.hash)).toBe(true);
      expect(rest.flatMap(({ turns }) => turns!.map(({ hash }) => hash))).toEqual(many.map(({ hash }) => hash).sort());
      expect(rest.map(({ continues }) => continues)).toEqual([undefined, "note-2"]);
      expect(lines.at(-1)).toContain("1 rows, $3.00");
      expect(code).toBe(0);
    });

    it("uploads what it always did to a server that cannot add parts up", async () => {
      const { code, requests, lines } = await run((_, [row]) => answer(scored(row!, 1)));
      expect(requests).toHaveLength(1);
      expect(lines.at(-1)).toContain("$1.00");
      expect(code).toBe(0);
    });

    it.each([
      ["an error", () => new Response("no", { status: 500 }), "The next sync tries again."],
      ["a closed slot", () => new Response("no", { status: 429 }), "The next sync tries again."],
      ["a lost connection", () => { throw new TypeError("fetch failed"); }, "fetch failed"],
      ["a part that does not count", (row: Row) => answer({ ...scored(row, 0), trustLevel: "quarantined", measurement: undefined,
        reasons: [{ code: "turn_conflict", message: "Already claimed." }] }), "was not counted. Already claimed."],
    ] as const)("keeps the first score, the watermark and the exit code after %s", async (_label, fail, message) => {
      for (const failing of [2, 3]) {
        const { code, text, lines, watermark } = await run((n, [row]) =>
          n === failing ? fail(row!) : answer(scored(row!, n, `note-${n}`)));
        expect(code).toBe(0);
        expect(watermark).toBe(today);
        expect(text).toContain(message);
        expect(lines.at(-1)).toContain(`$${failing - 1}.00`);
      }
    });

    it("sends the days whose rest did not go up again, however far back they are", async () => {
      const days = ["2026-08-18", "2026-08-19", today];
      const lost = await run((n, rows) => {
        if (n === 4) throw new TypeError("fetch failed");
        return answer(...rows.map((row) => scored(row, 1, `note-${n}`)));
      }, {}, days);
      expect(lost.requests).toHaveLength(4);
      expect(lost.watermark).toBe("2026-08-20");
      expect(lost.code).toBe(0);
    });

    it("moves on to the next day when the server refuses the rest of one", async () => {
      const { requests, watermark } = await run((n, rows) => n === 3
        ? new Response("no", { status: 500 })
        : answer(...rows.map((row) => scored(row, 1, `note-${n}`))), {}, ["2026-08-21", today]);
      expect(requests.flat().map((row) => row.day)).toEqual(["2026-08-21", today, today, "2026-08-21", "2026-08-21"]);
      expect(watermark).toBe(today);
    });

    it("sends every day before the rest of any, and today's rest before yesterday's", async () => {
      const { requests } = await run((n, rows) => answer(...rows.map((row) => scored(row, 1, `note-${n}`))),
        {}, ["2026-08-21", today]);
      expect(requests.flat().map((row) => row.day))
        .toEqual(["2026-08-21", today, today, today, "2026-08-21", "2026-08-21"]);
    });

    it("uploads nothing on a dry run and stops when cancelled", async () => {
      expect((await run(() => { throw new Error("uploaded"); }, { dryRun: true })).requests).toHaveLength(0);
      const stop = new AbortController();
      const stored = freshConfig();
      await expect(run((n, rows) => {
        if (n === 4) stop.abort(new Error("stopped"));
        return answer(...rows.map((row) => scored(row, n, `note-${n}`)));
      }, { signal: stop.signal }, ["2026-08-18", "2026-08-19", today], stored)).rejects.toThrow("stopped");
      expect(JSON.parse(readFileSync(stored.path, "utf8")).lastSyncedDay).toBe("2026-08-20");
    });

    it("tries a day again when its note lapsed between two parts", async () => {
      const { watermark } = await run((n, rows) => answer(...rows.map((row) => row.continues && row.day === "2026-08-18"
        ? { ...scored(row, 0), trustLevel: "quarantined", reasons: [{ code: "part_mismatch", message: "Sync again." }] }
        : scored(row, n, `note-${n}`))), {}, ["2026-08-18", today]);
      expect(watermark).toBe("2026-08-20");
    });
  });

  it("leaves out only the smallest records past the most parts one day may have", () => {
    const row = { ...ONE_DAY[0]!, receipts: [] };
    const turns = Array.from({ length: 100 }, (_, i) =>
      ({ ...turn, hash: i.toString(16).padStart(64, "0"), inputTokens: 100 + i }));
    const bytes = Buffer.byteLength(JSON.stringify(turns[0])) + 1;
    const parts = splitTurns(row, turns, Buffer.byteLength(JSON.stringify({ ...row, turns: [] })) + 2_048 + 3 * bytes);
    expect(parts).toHaveLength(MAX_DAY_PARTS);
    expect(parts.every((part) => part.length === 3)).toBe(true);
    expect(Math.min(...parts.flat().map(({ inputTokens }) => inputTokens))).toBe(140);
  });

  it("says so for Claude Code behind a proxy, which drops the request id", async () => {
    const root = mkdtempSync(join(tmpdir(), "tbm-proxied-"));
    mkdirSync(join(root, "projects/p"), { recursive: true });
    writeFileSync(join(root, "projects/p/a.jsonl"), JSON.stringify({ type: "assistant", requestId: null,
      timestamp: "2026-08-22T10:00:00.000Z",
      message: { id: "msg_1", model: "claude-sonnet-5", usage: { input_tokens: 1000, output_tokens: 200 } } }));
    const lines: string[] = [];
    await sync({
      configPath: freshConfig().path, now: () => NOW, env: { ...ENV, CLAUDE_CONFIG_DIR: root }, home: root, dryRun: true,
      readUsage: async () => ONE_DAY, readTurns: () => new Map(), log: (line) => lines.push(line),
    });
    expect(lines.join("\n")).toContain("No Claude Code usage was recorded live");
  });

  it("says so when an agent was used but nothing was recorded live", async () => {
    const run = async (observations: Map<string, (typeof turn)[]>) => {
      const lines: string[] = [];
      await sync({
        configPath: freshConfig().path, now: () => NOW, env: ENV, home: tmpdir(), dryRun: true, log: (line) => lines.push(line),
        collectUsage: async (options) => {
          options?.onCall?.({ provider: "claude", day: "2026-08-22", at: NOW.getTime(), model: "claude-sonnet-5",
            nativeModel: "claude-sonnet-5", source: "req_1", id: "req_1", counters: turn });
          return { aggregates: ONE_DAY, receipts: new Map() };
        },
        readTurns: () => observations,
      });
      return lines.join("\n");
    };
    expect(await run(new Map())).toContain("No Claude Code usage was recorded live");
    expect(await run(new Map())).not.toContain("No Codex usage");
    expect(await run(new Map([[key, [turn]]]))).not.toContain("recorded live");
  });

  it("never totals a refused upload as spend, even if the old response omitted a price", async () => {
    const { path } = freshConfig();
    const lines: string[] = [];
    await sync({
      configPath: path, now: () => NOW, env: ENV, home: tmpdir(),
      readUsage: async () => ONE_DAY,
      fetch: async () => Response.json({
        days: [{ ...ONE_DAY[0], trustLevel: "quarantined", reasons: [{ code: "evidence_required", message: "No evidence" }] }],
        nextWatermark: null,
      }), log: (line) => lines.push(line),
    });
    expect(lines.join("\n")).toContain("No evidence");
    expect(lines.at(-1)).toContain("$0.00");
    expect(JSON.parse(readFileSync(path, "utf8")).lastSyncedDay).toBeNull();
  });

  it("sizes payloads in UTF-8 bytes", () => {
    const row = { ...ONE_DAY[0]!, model: "🧪".repeat(64), receipts: [] };
    const limit = JSON.stringify(row).length * 2 + 2;
    expect(pageDays([row, row], limit)).toHaveLength(2);
  });
});
