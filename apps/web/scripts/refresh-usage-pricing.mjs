// Replays the pinned snapshot:  node apps/web/scripts/refresh-usage-pricing.mjs
// Moves the pin to the newest:   node apps/web/scripts/refresh-usage-pricing.mjs --latest
// The pin lives in usage-rates.json. Review the rate diff before merging. Never
// fetch prices during a sync or a build. A given release must replay identically.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const repository = "BerriAI/litellm";
const file = "model_prices_and_context_window.json";
const target = new URL("../src/lib/usage-rates.json", import.meta.url);
const current = JSON.parse(await readFile(target, "utf8"));
const latest = process.argv.includes("--latest");

async function download(url) {
  const headers = process.env.GITHUB_TOKEN && url.startsWith("https://api.github.com/")
    ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

const revision = latest
  ? JSON.parse(await download(`https://api.github.com/repos/${repository}/commits?path=${file}&per_page=1`))[0].sha
  : current.revision;
const source = `https://raw.githubusercontent.com/${repository}/${revision}/${file}`;
const bytes = await download(source);
const sha256 = createHash("sha256").update(bytes).digest("hex");
if (!latest && sha256 !== current.sha256) throw new Error("Unexpected LiteLLM snapshot digest");
const entries = JSON.parse(bytes.toString("utf8"));

// Only makers' own text models, with an explicit historical list below.
// A reseller, regional route or priority SKU must not set the base price.
const families = new Map([
  ["anthropic", /^claude-/],
  ["openai", /^(?:gpt-(?:[3-6]|daybreak-)|o[134](?:-|$))/],
  ["gemini", /^gemini\/gemini-(?:[234]\.|[34]-|helium$|(?:flash|flash-lite|pro)-latest$)/],
  ["xai", /^xai\/grok-/],
  ["meta", /^meta\/muse-/],
  ["zai", /^zai\/glm-/],
  ["moonshot", /^moonshot\/kimi-/],
  ["deepseek", /^deepseek\/deepseek-/],
  ["minimax", /^minimax\/minimax-/i],
  ["mistral", /^mistral\/(?:devstral|codestral)-/],
  ["xiaomi_mimo", /^xiaomi_mimo\/mimo-/],
  ["qwen_ai_platform", /^qwen_ai_platform\/qwen/],
  ["tencent", /^tencent\/hy[34]/],
]);

const rates = new Map();
function add(name, entry) {
  const input = entry.input_cost_per_token;
  const output = entry.output_cost_per_token;
  const prices = [
    input,
    entry.cache_read_input_token_cost ?? input,
    entry.cache_creation_input_token_cost ?? input,
    output,
    entry.output_cost_per_reasoning_token ?? output,
  ].map((price) => {
    const pico = Math.round(price * 1e12);
    if (!Number.isFinite(price) || price < 0 || !Number.isSafeInteger(pico) ||
        Math.abs(price * 1e12 - pico) > 1e-6) {
      throw new Error(`Invalid or imprecise price for ${name}`);
    }
    return pico / 1e6;
  });
  if (rates.has(name)) throw new Error(`Duplicate model ${name}`);
  rates.set(name, prices);
}

for (const [key, entry] of Object.entries(entries)) {
  if (!families.get(entry.litellm_provider)?.test(key)) continue;
  if (!["chat", "responses"].includes(entry.mode) || /audio|image|tts|omni|robotics/.test(key)) continue;
  if (entry.input_cost_per_token == null || entry.output_cost_per_token == null) continue;
  add(key.split("/").at(-1).toLowerCase(), entry);
}

// These older releases have no direct API rate row in this snapshot.
for (const key of [
  "anthropic.claude-3-opus-20240229-v1:0",
  "anthropic.claude-3-5-sonnet-20240620-v1:0",
  "anthropic.claude-3-5-sonnet-20241022-v2:0",
  "anthropic.claude-3-5-haiku-20241022-v1:0",
  "anthropic.claude-3-7-sonnet-20250219-v1:0",
  "anthropic.claude-sonnet-4-20250514-v1:0",
  "anthropic.claude-opus-4-20250514-v1:0",
  "anthropic.claude-opus-4-1-20250805-v1:0",
  "vertex_ai/gemini-3-pro-preview",
]) {
  add(key.replace(/^(anthropic\.|vertex_ai\/)/, "").replace(/-v[12]:0$/, ""), entries[key]);
}

// Only alias declarations from a maker namespace whose target we priced.
for (const [key, { alias_of: alias }] of Object.entries(entries)) {
  if (!alias || !/^(?:claude-|gpt-|gemini\/gemini-|xai\/grok-|zai\/glm-|moonshot\/kimi-|deepseek\/deepseek-)/.test(key)) continue;
  const name = key.split("/").at(-1);
  const targetName = alias.split("/").at(-1);
  if (!rates.has(targetName)) throw new Error(`Missing alias target ${alias}`);
  if (rates.has(name)) throw new Error(`Duplicate alias ${name}`);
  rates.set(name, rates.get(targetName));
}

// LiteLLM drops models once they retire. Keep their last price, or days still
// inside the scoring window would be refused for a model that used to score.
for (const [name, prices] of Object.entries(current.usdPerMillion)) {
  if (!rates.has(name)) rates.set(name, prices);
}

const show = (prices) => prices.join(" / ");
const changes = [...rates.keys()].sort().flatMap((name) => {
  const before = current.usdPerMillion[name];
  const after = rates.get(name);
  if (!before) return [`- added \`${name}\`: ${show(after)}`];
  return show(before) === show(after) ? [] : [`- changed \`${name}\`: ${show(before)} to ${show(after)}`];
});

const lines = [...rates.keys()].sort().map((key) =>
  `    ${JSON.stringify(key)}: [${rates.get(key).join(", ")}]`,
);
const output = `{
  "source": "${source}",
  "sha256": "${sha256}",
  "revision": "${revision}",
  "usdPerMillion": {
${lines.join(",\n")}
  }
}
`;
// A newer revision with the same rates is not worth a release.
if (!latest || changes.length > 0) await writeFile(target, output);
console.log(changes.length > 0 ? changes.join("\n") : "No rate changes.");
