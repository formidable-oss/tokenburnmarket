/**
 * Finds SQL in a migration that singles out a Builder or writes scores by hand.
 * A correction has to select rows by their state and treat every Builder alike
 * (ADR 0011). This catches the honest mistake, not someone hiding one, so a
 * migration that touches scores still needs a careful review.
 */
const identity = String.raw`"?\b(?:handle|x_handle|github_id|email|(?:builder|device|owner|user)_id|created_by)\b"?(?:::\w+)?`;

const rules: [RegExp, string][] = [
  [/'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'/i, "names a row by its id"],
  [new RegExp(String.raw`${identity}\s*\)?\s*(?:=|<>|!=|~~?\*?|(?:not\s+)?(?:i?like|in)\b)\s*(?:any\s*)?\(?\s*(?:array\s*\[\s*)?'`, "i"),
    "selects a Builder by name or id"],
  [new RegExp(String.raw`'\s*=\s*(?:\w+\.|"\w+"\.)?${identity}`, "i"), "selects a Builder by name or id"],
];

const scores = /\b(?:usage_days|builder_days|credit_ledger|receipts|runtime_turns|positions|trades)\b/i;

export function migrationProblems(sql: string): string[] {
  const code = sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--.*$/gm, " ");
  const found = rules.filter(([pattern]) => pattern.test(code)).map(([, problem]) => problem);
  if (scores.test(code) && /\bvalues\s*\(/i.test(code)) found.push("writes literal values next to a score table");
  return [...new Set(found)];
}
