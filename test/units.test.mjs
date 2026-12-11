import { test } from "node:test";
import assert from "node:assert/strict";
import { findPrice, formatUsd, tokensCost, usageCost, usdToNano, worstCaseCost } from "../src/money.mjs";
import { classify, countMedia, ensureMaxOutput, inputTokensUpperBound, requestedMaxOutput, roughInputTokens } from "../src/request.mjs";
import { NdjsonTracker, SseSplitter, StreamTracker, fromAnthropic, fromOpenAI, parseSseBlock } from "../src/usage.mjs";
import { Budget } from "../src/budget.mjs";
import { FairQueue, QueueFullError } from "../src/queue.mjs";
import { cleanRecord } from "../src/ledger.mjs";

// ---------- money ----------

test("tokensCost: price per million tokens in nano-dollars, rounded up", () => {
  assert.equal(tokensCost(1_000_000, 1), usdToNano(1));
  assert.equal(tokensCost(1, 0.15), 150);
  assert.equal(tokensCost(3, 0.0001), 1); // 0.3 nano rounds up to 1
  assert.equal(tokensCost(0, 5), 0);
});

test("findPrice: exact name wins, then the longest prefix*", () => {
  const prices = { "claude-*": { input: 1, output: 1 }, "claude-opus-*": { input: 5, output: 25 }, "claude-opus-x": { input: 9, output: 9 } };
  assert.equal(findPrice(prices, "claude-opus-x").input, 9);
  assert.equal(findPrice(prices, "claude-opus-y").input, 5);
  assert.equal(findPrice(prices, "claude-haiku").input, 1);
  assert.equal(findPrice(prices, "gpt-x"), null);
  assert.equal(findPrice(prices, "__proto__"), null);
});

test("usageCost: cache reads and writes use their own prices", () => {
  const price = { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75 };
  const cost = usageCost(price, { input: 1000, output: 100, cacheRead: 2000, cacheWrite: 400 });
  // 1000*3 + 2000*0.3 + 400*3.75 + 100*15 = 3000 + 600 + 1500 + 1500 = 6600 USD per 1e6 tokens -> 0.0066 USD
  assert.equal(cost, usdToNano(0.0066));
});

test("usageCost: missing cache prices default to conservative values", () => {
  const cost = usageCost({ input: 1, output: 2 }, { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000 });
  assert.equal(cost, usdToNano(1 + 2)); // read at input price, write at 2x input
});

test("worstCaseCost uses the highest input price", () => {
  assert.equal(worstCaseCost({ input: 1, output: 4, cacheWrite: 2 }, 1_000_000, 1_000_000), usdToNano(2 + 4));
});

test("formatUsd", () => {
  assert.equal(formatUsd(usdToNano(1.5)), "$1.5000");
  assert.equal(formatUsd(150), "$0.000000");
  assert.equal(formatUsd(15000), "$0.000015");
});

// ---------- request ----------

test("inputTokensUpperBound is at least the UTF-8 size of the text", () => {
  const body = { model: "m", messages: [{ role: "user", content: "مرحبا بالعالم ".repeat(50) }] };
  assert.ok(inputTokensUpperBound(body) >= Buffer.byteLength(JSON.stringify(body)));
});

test("inputTokensUpperBound counts images as a fixed allowance, not base64 bytes", () => {
  const big = "A".repeat(200_000);
  const body = { model: "m", messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: `data:image/png;base64,${big}` } }] }] };
  const bound = inputTokensUpperBound(body, { mediaTokens: 1500 });
  assert.ok(bound < 5000, `bound ${bound}`);
  assert.ok(bound >= 1500);
  assert.equal(countMedia(body), 1);
  const anth = { model: "m", messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", data: big } }] }] };
  assert.equal(countMedia(anth), 1);
});

test("inputTokensUpperBound adds an allowance for tools", () => {
  const plain = { model: "m", messages: [{ role: "user", content: "x" }] };
  const tools = { ...plain, tools: [{ name: "t" }] };
  assert.ok(inputTokensUpperBound(tools) - inputTokensUpperBound(plain) >= 1000);
});

test("requestedMaxOutput and ensureMaxOutput", () => {
  assert.equal(requestedMaxOutput("openai", { max_completion_tokens: 50, max_tokens: 10 }), 50);
  assert.equal(requestedMaxOutput("openai", { max_tokens: 10 }), 10);
  assert.equal(requestedMaxOutput("anthropic", { max_tokens: 7 }), 7);
  assert.equal(requestedMaxOutput("openai", { max_tokens: -1 }), null);
  const b = {};
  assert.equal(ensureMaxOutput("openai", b, 99), 99);
  assert.equal(b.max_completion_tokens, 99);
  const a = {};
  ensureMaxOutput("anthropic", a, 88);
  assert.equal(a.max_tokens, 88);
});

test("classify: easy and not easy", () => {
  const routing = { localModel: "llama", models: ["gpt-test"], maxInputTokens: 100, maxOutputTokens: 200 };
  const ok = { model: "gpt-test", max_tokens: 100, messages: [{ role: "user", content: "Say hi" }] };
  assert.equal(classify("openai", ok, routing).easy, true);
  assert.equal(classify("openai", ok, null).easy, false);
  assert.equal(classify("openai", { ...ok, model: "other" }, routing).easy, false);
  assert.equal(classify("openai", { ...ok, model: "small-2026" }, { ...routing, models: ["small-*"] }).easy, true);
  assert.equal(classify("openai", { ...ok, model: "other" }, { ...routing, models: [] }).easy, true);
  assert.equal(classify("openai", { ...ok, tools: [{ type: "function" }] }, routing).easy, false);
  assert.equal(classify("openai", { ...ok, max_tokens: 500 }, routing).easy, false);
  assert.equal(classify("openai", { ...ok, max_tokens: undefined }, routing).easy, false);
  assert.equal(classify("openai", { ...ok, n: 2 }, routing).easy, false);
  assert.equal(classify("openai", { ...ok, response_format: { type: "json_schema" } }, routing).easy, false);
  assert.equal(classify("openai", { ...ok, messages: [{ role: "user", content: "x".repeat(1000) }] }, routing).easy, false);
  assert.equal(classify("anthropic", { ...ok, thinking: { type: "enabled", budget_tokens: 50 } }, routing).easy, false);
  assert.equal(classify("openai", { ...ok, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }] }, routing).easy, false);
  assert.equal(roughInputTokens({ system: "abcd", messages: [{ content: [{ type: "text", text: "efgh" }] }] }), 2);
});

// ---------- usage ----------

test("SseSplitter handles events split across chunks and CRLF", () => {
  const s = new SseSplitter();
  const enc = new TextEncoder();
  assert.deepEqual(s.push(enc.encode("data: {\"a\"")), []);
  assert.deepEqual(s.push(enc.encode(":1}\n")), []);
  const out = s.push(enc.encode("\ndata: x\r\n\r\ndata: tail"));
  assert.equal(out.length, 2);
  assert.equal(parseSseBlock(out[0]).data, '{"a":1}');
  assert.equal(parseSseBlock(out[1]).data, "x");
  assert.equal(s.flush(), "data: tail");
});

test("SseSplitter keeps multi-byte characters whole across chunk edges", () => {
  const s = new SseSplitter();
  const bytes = new TextEncoder().encode('data: {"t":"سلام"}\n\n');
  const out = [...s.push(bytes.slice(0, 15)), ...s.push(bytes.slice(15))];
  assert.equal(JSON.parse(parseSseBlock(out[0]).data).t, "سلام");
});

test("parseSseBlock: event name, multi-line data, comments", () => {
  assert.deepEqual(parseSseBlock(": comment\nevent: message_delta\ndata: a\ndata: b\n\n"), { event: "message_delta", data: "a\nb" });
});

test("StreamTracker openai: usage chunk, [DONE], usage-only detection", () => {
  const t = new StreamTracker("openai");
  assert.equal(t.onEvent({ data: JSON.stringify({ choices: [{ delta: { content: "hi" } }] }) }), false);
  assert.equal(t.onEvent({ data: JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } }) }), true);
  assert.equal(t.complete, false);
  t.onEvent({ data: "[DONE]" });
  assert.equal(t.complete, true);
  assert.deepEqual(t.usage, { input: 6, output: 3, cacheRead: 4, cacheWrite: 0, cacheWrite1h: 0 });
});

test("StreamTracker anthropic: message_delta counts are cumulative, not added", () => {
  const t = new StreamTracker("anthropic");
  t.onEvent({ event: "message_start", data: JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 1 } } }) });
  t.onEvent({ event: "message_delta", data: JSON.stringify({ type: "message_delta", usage: { output_tokens: 10 } }) });
  t.onEvent({ event: "message_delta", data: JSON.stringify({ type: "message_delta", usage: { output_tokens: 15, input_tokens: 25 } }) });
  assert.equal(t.complete, false);
  t.onEvent({ event: "message_stop", data: JSON.stringify({ type: "message_stop" }) });
  assert.equal(t.complete, true);
  assert.deepEqual(t.usage, { input: 25, output: 15, cacheRead: 100, cacheWrite: 5, cacheWrite1h: 0 });
});

test("StreamTracker anthropic: error event marks the stream as failed", () => {
  const t = new StreamTracker("anthropic");
  t.onEvent({ event: "error", data: JSON.stringify({ type: "error", error: { type: "overloaded_error" } }) });
  assert.equal(t.error, true);
});

test("NdjsonTracker reads the final Ollama object", () => {
  const t = new NdjsonTracker();
  const enc = new TextEncoder();
  t.push(enc.encode('{"message":{"content":"a"},"done":false}\n{"done":true,"prompt_e'));
  t.push(enc.encode('val_count":12,"eval_count":34}'));
  t.flush();
  assert.equal(t.complete, true);
  assert.deepEqual(t.usage, { input: 12, output: 34, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
});

test("fromOpenAI / fromAnthropic ignore junk", () => {
  assert.equal(fromOpenAI(null), null);
  assert.deepEqual(fromOpenAI({ prompt_tokens: 5, completion_tokens: -3, prompt_tokens_details: { cached_tokens: 9 } }), { input: 0, output: 0, cacheRead: 5, cacheWrite: 0, cacheWrite1h: 0 });
  assert.deepEqual(fromAnthropic({ input_tokens: "7" }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
});

// ---------- budget ----------

test("Budget: reservations count against the cap until settled", () => {
  const b = new Budget({ p: { monthlyUsd: 1 } });
  const now = new Date("2026-12-10T10:00:00Z");
  const a = b.reserve("p", usdToNano(0.6), now);
  assert.equal(a.ok, true);
  const c = b.reserve("p", usdToNano(0.6), now);
  assert.equal(c.ok, false);
  assert.equal(c.reason, "monthly cap");
  b.settle(a.id, usdToNano(0.1));
  assert.equal(b.reserve("p", usdToNano(0.6), now).ok, true);
  assert.equal(b.state("p", now).monthSpent, usdToNano(0.1));
});

test("Budget: daily cap and a new day", () => {
  const b = new Budget({ p: { monthlyUsd: 100, dailyUsd: 1 } });
  const day1 = new Date("2026-12-10T23:00:00Z");
  const r = b.reserve("p", usdToNano(1), day1);
  b.settle(r.id, usdToNano(1));
  assert.equal(b.reserve("p", 1, day1).reason, "daily cap");
  assert.equal(b.reserve("p", 1, new Date("2026-12-11T00:00:01Z")).ok, true);
});

test("Budget: a new month starts from zero; ledger replay counts", () => {
  const b = new Budget({ p: { monthlyUsd: 1 } });
  b.record("p", usdToNano(1), new Date("2026-11-30T12:00:00Z"));
  assert.equal(b.reserve("p", 1, new Date("2026-11-30T13:00:00Z")).ok, false);
  assert.equal(b.reserve("p", 1, new Date("2026-12-01T00:00:00Z")).ok, true);
});

test("Budget: many reservations in a row never pass the cap", () => {
  const b = new Budget({ p: { monthlyUsd: 1 } });
  const ok = [];
  for (let i = 0; i < 100; i++) if (b.reserve("p", usdToNano(0.03)).ok) ok.push(i);
  assert.equal(ok.length, 33);
  assert.equal(b.remaining("p"), usdToNano(0.01));
  assert.equal(b.reserve("x", 1).ok, false);
});

// ---------- queue ----------

test("FairQueue: round-robin between members", async () => {
  const q = new FairQueue({ maxConcurrent: 1, maxQueue: 10 });
  const order = [];
  const first = await q.acquire("a");
  const p = [];
  for (const m of ["a", "a", "a", "b", "c"]) p.push(q.acquire(m).then((rel) => { order.push(m); rel(); }));
  first();
  await Promise.all(p);
  assert.deepEqual(order, ["a", "b", "c", "a", "a"]);
});

test("FairQueue: full queue rejects; abort removes a waiter", async () => {
  const q = new FairQueue({ maxConcurrent: 1, maxQueue: 1 });
  const rel = await q.acquire("a");
  const ac = new AbortController();
  const waiting = q.acquire("b", ac.signal);
  await assert.rejects(q.acquire("c"), QueueFullError);
  ac.abort(new Error("gone"));
  await assert.rejects(waiting, /gone/);
  assert.equal(q.waiting, 0);
  rel();
  assert.equal(q.running, 0);
  const again = await q.acquire("c");
  again();
  again(); // second call is ignored
  assert.equal(q.running, 0);
});

// ---------- ledger ----------

test("cleanRecord keeps only known fields", () => {
  const out = cleanRecord({ ts: "t", project: "p", authorization: "Bearer secret", headers: { a: 1 }, costNano: 5, model: { x: 1 } });
  assert.deepEqual(Object.keys(out).sort(), ["costNano", "model", "project", "ts"]);
  assert.equal(out.model, "[object Object]");
});
