// Money is kept as integer nano-dollars (1e-9 USD) so sums never drift.
// Prices in the config are USD per million tokens.

export const NANO_PER_USD = 1_000_000_000;

export function usdToNano(usd) {
  return Math.round(Number(usd) * NANO_PER_USD);
}

export function nanoToUsd(nano) {
  return Math.round(nano) / NANO_PER_USD;
}

/** Format nano-dollars as "$1.2345" (4 decimals, or more for tiny non-zero amounts). */
export function formatUsd(nano) {
  const usd = nanoToUsd(nano);
  if (usd !== 0 && Math.abs(usd) < 0.0001) return `$${usd.toFixed(6)}`;
  return `$${usd.toFixed(4)}`;
}

/** Cost of `tokens` at `perMillion` USD per 1M tokens, rounded up to a whole nano-dollar. */
export function tokensCost(tokens, perMillion) {
  if (!tokens || !perMillion) return 0;
  // perMillion USD / 1e6 tokens = perMillion * 1000 nano-dollars per token.
  return Math.ceil(tokens * perMillion * 1000 - 1e-6);
}

/**
 * Find the price entry for a model. Exact names win; then the longest matching "prefix*".
 * Returns null when the model has no price.
 */
export function findPrice(prices, model) {
  if (!prices || typeof model !== "string") return null;
  if (Object.hasOwn(prices, model)) return prices[model];
  let best = null;
  let bestLen = -1;
  for (const [name, entry] of Object.entries(prices)) {
    if (!name.endsWith("*")) continue;
    const prefix = name.slice(0, -1);
    if (model.startsWith(prefix) && prefix.length > bestLen) {
      best = entry;
      bestLen = prefix.length;
    }
  }
  return best;
}

/** Fill the optional cache prices with conservative defaults. */
export function normalizePrice(entry) {
  const input = Number(entry.input);
  const output = Number(entry.output);
  return {
    input,
    output,
    cachedInput: entry.cachedInput !== undefined ? Number(entry.cachedInput) : input,
    cacheWrite: entry.cacheWrite !== undefined ? Number(entry.cacheWrite) : input * 2,
    cacheWrite1h: entry.cacheWrite1h !== undefined ? Number(entry.cacheWrite1h) : input * 2,
  };
}

/**
 * Cost of normalized usage: { input, output, cacheRead, cacheWrite, cacheWrite1h } where `input`
 * is the input tokens that were neither read from nor written to the cache.
 */
export function usageCost(price, usage) {
  const p = normalizePrice(price);
  return (
    tokensCost(usage.input, p.input) +
    tokensCost(usage.cacheRead, p.cachedInput) +
    tokensCost(usage.cacheWrite, p.cacheWrite) +
    tokensCost(usage.cacheWrite1h ?? 0, p.cacheWrite1h) +
    tokensCost(usage.output, p.output)
  );
}

/**
 * Worst-case cost: every input token at the highest input price that can apply, plus all
 * allowed output. Cache writes are billed separately only by Anthropic (`cacheWrites`).
 */
export function worstCaseCost(price, inputTokens, outputTokens, { cacheWrites = true } = {}) {
  const p = normalizePrice(price);
  const inPrice = Math.max(p.input, p.cachedInput, cacheWrites ? Math.max(p.cacheWrite, p.cacheWrite1h) : 0);
  return tokensCost(inputTokens, inPrice) + tokensCost(outputTokens, p.output);
}
