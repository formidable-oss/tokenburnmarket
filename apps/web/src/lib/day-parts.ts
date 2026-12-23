/*
  A day with more runtime turns than one upload can carry arrives in parts.

  The parts come in ascending hash order. The server answers each one with a
  signed note of what has counted so far, and the Collector sends that note back
  with the next part. A part may only hold hashes above the last one counted, so
  no turn can count twice, however often a part is sent. The server keeps no
  state for an upload in progress.

  The note is bound to one Device and one row: the same day, model, history and
  receipts. It lapses after a few minutes. A day that grew in the meantime, or
  whose upload broke off, starts again from its first part.
*/
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { RuntimeTurn, SyncDay } from "@tokenburnmarket/core";
import type { Identity } from "./provider-bindings";

export const counters = ["inputTokens", "cachedInputTokens", "cacheWriteTokens", "outputTokens", "reasoningTokens"] as const;

/** Long enough for one part to upload and the next to be sent. */
export const NOTE_LIFETIME_MS = 10 * 60_000;

export type Counted = Pick<RuntimeTurn, (typeof counters)[number]> & {
  /** Turns counted so far. */
  turns: number;
  /** The highest turn hash counted so far. */
  lastHash: string;
};

function sign(device: Identity, row: SyncDay, body: string): Buffer {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set. It signs the parts of a large day.");
  const receipts = createHash("sha256").update([...row.receipts].sort().join("")).digest("hex");
  const bound = [device.builderId, device.id, row.day, row.provider, row.model, ...counters.map((k) => row[k]), receipts];
  return createHmac("sha256", secret).update("tbm-day-part-v1:" + JSON.stringify([bound, body])).digest();
}

export function sealCounted(device: Identity, row: SyncDay, counted: Counted, now: Date): string {
  const until = now.getTime() + NOTE_LIFETIME_MS;
  const body = Buffer.from(JSON.stringify({ ...counted, until })).toString("base64url");
  return `${body}.${sign(device, row, body).toString("base64url")}`;
}

/** What the earlier parts counted, or null when the note is not ours, not for this row or too old. */
export function openCounted(device: Identity, row: SyncDay, note: string, now: Date): Counted | null {
  const [body = "", signature = ""] = note.split(".");
  const offered = Buffer.from(signature, "base64url");
  const expected = sign(device, row, body);
  if (offered.length !== expected.length || !timingSafeEqual(offered, expected)) return null;
  const { until, ...counted } = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Counted & { until: number };
  return now.getTime() <= until ? counted : null;
}
