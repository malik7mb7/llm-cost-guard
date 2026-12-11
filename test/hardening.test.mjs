// Regression tests for the hardening round: input bounds, lost connections, crashes,
// the ledger file, the shared queue, request fields that change prices, and output safety.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateConfig } from "../src/config.mjs";
import { Ledger, effectiveRecords } from "../src/ledger.mjs";
import { usageCost, usdToNano, worstCaseCost } from "../src/money.mjs";
import { FairQueue, QueueFullError } from "../src/queue.mjs";
import { buildReport, isoWeek, renderMarkdown, writeMissingReports } from "../src/report.mjs";
import { externalInputs, inputTokensUpperBound, requestedMaxOutput, unpriceableField } from "../src/request.mjs";
import { limitOllamaBody } from "../src/server.mjs";
import { fromAnthropic } from "../src/usage.mjs";
import { MEMBER_TOKENS, PRICES, fakeUpstream, json, openaiAnswer, readSse, removeDir, sleep, sse, startGuard, tempDir, tokenAuth, waitFor, PROJECT_TOKEN, FAKE_SERVER_KEY } from "./helpers.mjs";

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

async function setup(opts) {
  const g = await startGuard(opts);
  cleanup.push(async () => {
    await g.close().catch(() => {});
    removeDir(g.dataDir);
  });
  return g;
}

async function upstream(handler) {
  const u = await fakeUpstream(handler);
  cleanup.push(() => u.close());
  return u;
}

function lines(g) {
  const f = join(g.dataDir, "ledger.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
}

const done = (g) => lines(g).filter((r) => r.type === "request");

function post(g, path, body, headers = {}) {
  return fetch(`${g.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer sk-test-FAKE-x", ...headers }, body: JSON.stringify(body) });
}

const chat = (extra = {}) => ({ model: "gpt-test", max_tokens: 100, messages: [{ role: "user", content: "Hello" }], ...extra });

// ---------- 1. input bound ----------

test("text documents and base64 files count by their size, not a flat allowance", () => {
  const text = "word ".repeat(100_000);
  const doc = { model: "m", max_tokens: 10, messages: [{ role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: text } }] }] };
  assert.ok(inputTokensUpperBound(doc, { kind: "anthropic" }) >= text.length);
  const file = { model: "m", messages: [{ role: "user", content: [{ type: "file", file: { file_data: `data:application/pdf;base64,${"A".repeat(50_000)}` } }] }] };
  assert.ok(inputTokensUpperBound(file) >= 50_000);
  const audio = { model: "m", messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "B".repeat(40_000) } }] }] };
  assert.ok(inputTokensUpperBound(audio) >= 40_000);
  const img = { model: "m", messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", data: "C".repeat(400_000) } }] }] };
  assert.ok(inputTokensUpperBound(img, { mediaTokens: 3000 }) < 4000);
});

test("tools add a larger allowance (built-in tools carry long hidden text)", () => {
  const plain = { model: "m", messages: [{ role: "user", content: "x" }] };
  assert.ok(inputTokensUpperBound({ ...plain, tools: [{ type: "bash_20250124", name: "bash" }] }, { kind: "anthropic" }) - inputTokensUpperBound(plain) >= 4096);
});

test("externalInputs finds content the proxy cannot measure", () => {
  const msg = (part) => ({ model: "m", messages: [{ role: "user", content: [part] }] });
  assert.deepEqual(externalInputs("anthropic", msg({ type: "document", source: { type: "url", url: "https://example.com/a.pdf" } })), ["document by url"]);
  assert.deepEqual(externalInputs("anthropic", msg({ type: "document", source: { type: "file", file_id: "f" } })), ["document by file"]);
  assert.deepEqual(externalInputs("anthropic", msg({ type: "document", source: { type: "text", data: "x" } })), []);
  assert.deepEqual(externalInputs("openai", msg({ type: "file", file: { file_id: "f" } })), ["file by ID"]);
  assert.deepEqual(externalInputs("openai", msg({ type: "file", file: { file_data: "x" } })), []);
  assert.equal(externalInputs("anthropic", { model: "m", messages: [], mcp_servers: [{ url: "x" }] }).length, 1);
  assert.equal(externalInputs("anthropic", { model: "m", messages: [], tools: [{ type: "web_search_20250305", name: "web_search" }] }).length, 1);
  assert.equal(externalInputs("anthropic", { model: "m", messages: [], tools: [{ name: "mine", input_schema: {} }, { type: "custom", name: "c" }, { type: "text_editor_20250728", name: "e" }] }).length, 0);
  assert.equal(externalInputs("openai", { model: "m", messages: [], web_search_options: {} }).length, 1);
});

test("a big text document is held to the cap (no overspend)", async () => {
  const up = await upstream((req, res) => json(res, 200, { type: "message", content: [], usage: { input_tokens: 200_000, output_tokens: 10 } }));
  const g = await setup({ anthropic: up.url, projects: { web: { monthlyUsd: 1 } } });
  const body = { model: "claude-test-1", max_tokens: 10, messages: [{ role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: "word ".repeat(200_000) } }] }] };
  const rs = await Promise.all(Array.from({ length: 5 }, () => post(g, "/p/web/v1/messages", body, { "x-api-key": "k", authorization: "" })));
  assert.ok(rs.every((r) => r.status === 429), rs.map((r) => r.status).join(","));
  assert.equal(up.requests.length, 0);
});

test("external inputs are refused unless an allowance is configured", async () => {
  const up = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "x", { prompt_tokens: 1, completion_tokens: 1 })));
  const body = chat({ messages: [{ role: "user", content: [{ type: "file", file: { file_id: "file-1" } }] }] });
  const g = await setup({ openai: up.url });
  const res = await post(g, "/p/web/v1/chat/completions", body);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /externalInputTokens/);
  assert.equal(up.requests.length, 0);
  assert.equal(lines(g)[0].type, "rejected");
  const g2 = await setup({ openai: up.url, defaults: { externalInputTokens: 50_000 } });
  assert.equal((await post(g2, "/p/web/v1/chat/completions", body)).status, 200);
  const reserve = lines(g2).find((r) => r.type === "reserve");
  assert.ok(reserve.costNano >= usdToNano(50_000 / 1e6), "the allowance is part of the reservation");
});

// ---------- 2. lost connections and timeouts ----------

test("connection lost after the request was sent: charged at worst case, no retry", async () => {
  const up = await upstream(async (req, res) => {
    await sleep(20);
    res.socket.destroy();
  });
  const g = await setup({ openai: up.url });
  const res = await post(g, "/p/web/v1/chat/completions", chat());
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("x-should-retry"), "false");
  assert.equal(up.requests.length, 1);
  const [rec] = done(g);
  assert.equal(rec.estimated, true);
  assert.ok(rec.costNano > 0);
  assert.equal(rec.costNano, lines(g).find((r) => r.type === "reserve").costNano);
});

test("no connection at all: charged nothing", async () => {
  const up = await upstream(() => {});
  const dead = up.url;
  await up.close();
  const g = await setup({ openai: dead });
  const res = await post(g, "/p/web/v1/chat/completions", chat());
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("x-should-retry"), "false");
  assert.equal(done(g)[0].costNano, 0);
});

test("an upstream that never answers times out and is charged at worst case", async () => {
  const up = await upstream(() => new Promise(() => {}));
  const g = await setup({ openai: up.url, defaults: { upstreamTimeoutMs: 1000 } });
  const t0 = Date.now();
  const res = await post(g, "/p/web/v1/chat/completions", chat());
  assert.equal(res.status, 502);
  assert.match((await res.json()).error.message, /timed out/);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(done(g)[0].estimated, true);
  assert.ok(done(g)[0].costNano > 0);
});

test("a gzip answer is decoded and counted", async () => {
  const { gzipSync } = await import("node:zlib");
  const up = await upstream((req, res, body) => {
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
    res.end(gzipSync(JSON.stringify(openaiAnswer(body.model, "zipped", { prompt_tokens: 3, completion_tokens: 2 }))));
  });
  const g = await setup({ openai: up.url });
  const res = await post(g, "/p/web/v1/chat/completions", chat());
  assert.equal((await res.json()).choices[0].message.content, "zipped");
  assert.equal(done(g)[0].output, 2);
});

// ---------- 3. crashes and shutdown ----------

test("a reservation without its result (crash) counts at worst case after restart", async () => {
  const dataDir = tempDir();
  cleanup.push(() => removeDir(dataDir));
  const ts = new Date().toISOString();
  writeFileSync(join(dataDir, "ledger.jsonl"), [
    JSON.stringify({ ts, type: "reserve", rid: "a1", project: "web", provider: "openai", model: "gpt-test", costNano: usdToNano(0.4) }),
    JSON.stringify({ ts, type: "reserve", rid: "b2", project: "web", provider: "openai", model: "gpt-test", costNano: usdToNano(0.3) }),
    JSON.stringify({ ts, type: "request", rid: "b2", project: "web", provider: "openai", model: "gpt-test", route: "upstream", costNano: usdToNano(0.01) }),
  ].join("\n") + "\n");
  const g = await startGuard({ dataDir, projects: { web: { monthlyUsd: 1 } } });
  try {
    assert.equal(g.guard.budget.state("web").monthSpent, usdToNano(0.41));
  } finally {
    await g.close();
  }
  const eff = effectiveRecords(new Ledger(dataDir).read());
  const orphan = eff.find((r) => r.rid === "a1");
  assert.equal(orphan.type, "request");
  assert.equal(orphan.estimated, true);
  assert.equal(eff.filter((r) => r.rid === "b2").length, 1);
});

test("close() lets running requests finish and records them", async () => {
  const up = await upstream((req, res, body) => sse(res, [{ data: { choices: [{ index: 0, delta: { content: "a" } }] } }, { data: { choices: [], usage: { prompt_tokens: 4, completion_tokens: 1 } } }, { data: "[DONE]" }], { delay: 150 }));
  const g = await setup({ openai: up.url });
  const pending = post(g, "/p/web/v1/chat/completions", chat({ stream: true })).then((r) => r.text());
  await waitFor(() => up.requests.length === 1);
  await g.close();
  await pending;
  const [rec] = done(g);
  assert.equal(rec.estimated, false);
  assert.equal(rec.output, 1);
});

test("close() with a short grace aborts and charges the running request", async () => {
  const up = await upstream((req, res) => sse(res, Array(100).fill({ data: { choices: [{ index: 0, delta: { content: "a" } }] } }), { delay: 50 }));
  const g = await setup({ openai: up.url });
  const pending = post(g, "/p/web/v1/chat/completions", chat({ stream: true })).then((r) => r.text()).catch(() => "");
  await waitFor(() => up.requests.length === 1);
  await sleep(60);
  await g.guard.close({ graceMs: 50 });
  await pending;
  const [rec] = done(g);
  assert.equal(rec.estimated, true);
  assert.ok(rec.costNano > 0);
});

// ---------- 4. ledger file ----------

test("a cut last line is repaired so the next record is not lost", async () => {
  const dataDir = tempDir();
  cleanup.push(() => removeDir(dataDir));
  const ts = new Date().toISOString();
  writeFileSync(join(dataDir, "ledger.jsonl"), JSON.stringify({ ts, type: "request", project: "web", costNano: usdToNano(0.1) }) + "\n" + `{"ts":"${ts}","type":"request","project":"web","cos`);
  const up = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "x", { prompt_tokens: 1000, completion_tokens: 1000 })));
  let g = await startGuard({ openai: up.url, dataDir });
  await (await post(g, "/p/web/v1/chat/completions", chat())).text();
  const spent = g.guard.budget.state("web").monthSpent;
  await g.close();
  g = await startGuard({ openai: up.url, dataDir });
  assert.equal(g.guard.budget.state("web").monthSpent, spent);
  await g.close();
});

test("a lock file that stopped being refreshed is stale, even if its process ID is alive", async () => {
  const dataDir = tempDir();
  cleanup.push(() => removeDir(dataDir));
  const lock = join(dataDir, "proxy.lock");
  writeFileSync(lock, String(process.pid)); // a live pid, as after Windows reuses an ID
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lock, old, old);
  const g = await startGuard({ dataDir });
  await g.close();
  writeFileSync(lock, String(process.pid)); // fresh lock of a live process: refused
  await assert.rejects(startGuard({ dataDir }), /Another llm-cost-guard/);
});

// ---------- 5. shared Ollama ----------

test("queue: one member cannot fill the whole queue", async () => {
  const q = new FairQueue({ maxConcurrent: 1, maxQueue: 10, memberMaxWaiting: 2 });
  const rel = await q.acquire("a");
  const a1 = q.acquire("a");
  const a2 = q.acquire("a");
  await assert.rejects(q.acquire("a"), QueueFullError);
  const b = q.acquire("b");
  const order = [];
  for (const [name, p] of [["a1", a1], ["b", b], ["a2", a2]]) p.then((r) => { order.push(name); r(); });
  rel();
  await Promise.all([a1, b, a2]);
  await sleep(0);
  assert.deepEqual(order, ["a1", "b", "a2"]);
  assert.equal(q.running, 0);
});

test("queue: per-member running limit lets others use free slots", async () => {
  const q = new FairQueue({ maxConcurrent: 2, maxQueue: 10, memberMaxRunning: 1 });
  const a = await q.acquire("a");
  let a2done = false;
  const a2 = q.acquire("a").then((r) => {
    a2done = true;
    return r;
  });
  const b = await q.acquire("b"); // the second slot goes to b, not a's second request
  await sleep(5);
  assert.equal(a2done, false);
  a();
  (await a2)();
  b();
  assert.equal(q.running, 0);
});

test("limitOllamaBody caps generation, context and strips keep_alive", () => {
  const share = { maxPredict: 512, maxCtx: 4096 };
  const g = limitOllamaBody("/api/generate", { model: "m", keep_alive: -1, options: { num_predict: -1, num_ctx: 1_000_000 } }, share);
  assert.deepEqual([g.keep_alive, g.options.num_predict, g.options.num_ctx], [undefined, 512, 4096]);
  assert.equal(limitOllamaBody("/api/chat", { model: "m" }, share).options.num_predict, 512);
  assert.equal(limitOllamaBody("/api/chat", { model: "m", options: { num_predict: 100 } }, share).options.num_predict, 100);
  const v1 = limitOllamaBody("/v1/chat/completions", { model: "m", max_completion_tokens: 99999 }, share);
  assert.deepEqual([v1.max_tokens, v1.max_completion_tokens], [512, undefined]);
  assert.equal(limitOllamaBody("/v1/messages", { model: "m", max_tokens: 10 }, share).max_tokens, 10);
});

test("shared Ollama: limits are applied on the wire, and long requests time out", async () => {
  const ollama = await upstream(async (req, res, body) => {
    if (body.prompt === "slow") return; // never answers
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.end(`${JSON.stringify({ done: true, prompt_eval_count: 1, eval_count: 1 })}\n`);
  });
  const g = await setup({ ollama: ollama.url, ollamaShare: { maxPredict: 256, requestTimeoutMs: 1000, members: { sara: tokenAuth(MEMBER_TOKENS.sara) } } });
  const auth = { authorization: `Bearer ${MEMBER_TOKENS.sara}` };
  await (await post(g, "/ollama/api/generate", { model: "m", prompt: "x", keep_alive: "24h", options: { num_predict: -1 } }, auth)).text();
  assert.equal(ollama.requests[0].json.options.num_predict, 256);
  assert.equal(ollama.requests[0].json.keep_alive, undefined);
  const t0 = Date.now();
  const slow = await post(g, "/ollama/api/generate", { model: "m", prompt: "slow" }, auth);
  assert.equal(slow.status, 502);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(g.guard.ollamaQueue.running, 0, "the slot is free again");
});

// ---------- 6 + 7. fields that change the price ----------

test("both output limits: the larger one is reserved", () => {
  assert.equal(requestedMaxOutput("openai", { max_completion_tokens: 1, max_tokens: 200_000 }), 200_000);
});

test("service_tier priority and model lists are refused", async () => {
  assert.match(unpriceableField("openai", { service_tier: "priority" }), /service_tier/);
  assert.equal(unpriceableField("openai", { service_tier: "flex" }), null);
  assert.match(unpriceableField("openai", { models: ["a", "b"] }), /models/);
  const up = await upstream((req, res) => json(res, 200, {}));
  const g = await setup({ openai: up.url });
  assert.equal((await post(g, "/p/web/v1/chat/completions", chat({ service_tier: "priority" }))).status, 400);
  assert.equal((await post(g, "/p/web/v1/chat/completions", chat({ models: ["gpt-test", "other"] }))).status, 400);
  assert.equal(up.requests.length, 0);
});

test("1-hour cache writes are read and priced on their own", () => {
  const u = fromAnthropic({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 } });
  assert.deepEqual([u.cacheWrite, u.cacheWrite1h], [400, 600]);
  const price = { input: 3, output: 15, cacheWrite: 3.75, cacheWrite1h: 6 };
  assert.equal(usageCost(price, u), usdToNano((400 * 3.75 + 600 * 6) / 1e6));
  assert.equal(worstCaseCost(price, 1_000_000, 0), usdToNano(6));
});

test("if another, pricier model answered, the higher cost is charged", async () => {
  const up = await upstream((req, res) => json(res, 200, openaiAnswer("gpt-big", "x", { prompt_tokens: 1000, completion_tokens: 1000 })));
  const g = await setup({ openai: up.url });
  g.cfg.prices["gpt-big"] = { input: 10, output: 40 };
  await (await post(g, "/p/web/v1/chat/completions", chat())).text();
  const [rec] = done(g);
  assert.equal(rec.answeredModel, "gpt-big");
  assert.equal(rec.costNano, usdToNano((1000 * 10 + 1000 * 40) / 1e6));
});

// ---------- low ----------

test("a last SSE event without the closing blank line is still counted", async () => {
  const up = await upstream((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\ndata: [DONE]\n');
  });
  const g = await setup({ openai: up.url });
  const events = await readSse(await post(g, "/p/web/v1/chat/completions", chat({ stream: true })));
  assert.equal(events.at(-1), "[DONE]");
  const [rec] = done(g);
  assert.equal(rec.estimated, false);
  assert.equal(rec.output, 1);
});

test("project names from Object.prototype are unknown projects", async () => {
  const g = await setup({});
  for (const n of ["__proto__", "constructor", "toString"]) assert.equal((await post(g, `/p/${n}/v1/chat/completions`, chat())).status, 404);
});

test("model names cannot forge log lines or break the report table", async () => {
  const up = await upstream((req, res) => json(res, 400, {}));
  const g = await setup({ openai: up.url, defaults: {} });
  g.cfg.prices["evil*"] = { input: 1, output: 1 };
  await (await post(g, "/p/web/v1/chat/completions", chat({ model: "evil\n2026-01-01 web upstream x 200 $0 | col \u001b[2J" }))).text();
  assert.equal(g.logs.length, 1);
  assert.doesNotMatch(g.logs[0], /[\n\u001b]/);
  const md = renderMarkdown(buildReport(g.cfg, g.guard.ledger.read(), isoWeek(new Date())));
  const row = md.split("\n").find((l) => l.startsWith("| evil"));
  assert.match(row, /\\\|/);
  assert.equal(row.split(/(?<!\\)\|/).length, 8);
});

test("the local model gets no account headers", async () => {
  const ollama = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "x", { prompt_tokens: 1, completion_tokens: 1 })));
  const g = await setup({ openai: "http://127.0.0.1:9", ollama: ollama.url, projects: { web: { monthlyUsd: 1, routing: { localModel: "l", maxOutputTokens: 200 } } } });
  await (await post(g, "/p/web/v1/chat/completions", chat(), { "openai-organization": "org-x", "openai-project": "proj-x", "anthropic-beta": "b" })).text();
  const h = ollama.requests[0].headers;
  assert.deepEqual([h.authorization, h["openai-organization"], h["openai-project"], h["anthropic-beta"]], [undefined, undefined, undefined, undefined]);
});

test("requests through a reverse proxy count as remote", async () => {
  const up = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "x", { prompt_tokens: 1, completion_tokens: 1 })));
  const g = await setup({ openai: up.url, env: { TEST_OPENAI_KEY: FAKE_SERVER_KEY }, projects: { open: { monthlyUsd: 1 }, team: { monthlyUsd: 1, auth: tokenAuth(PROJECT_TOKEN) } } });
  const fwd = { "x-forwarded-for": "203.0.113.9" };
  assert.equal((await fetch(`${g.url}/status`, { headers: fwd })).status, 403);
  assert.equal((await post(g, "/p/open/v1/chat/completions", chat(), fwd)).status, 403);
  assert.equal((await post(g, "/p/team/v1/chat/completions", chat(), { ...fwd, authorization: `Bearer ${PROJECT_TOKEN}` })).status, 200);
  assert.equal((await post(g, "/p/open/v1/chat/completions", chat())).status, 200);
});

test("weekly report waits for requests that started in the week", () => {
  const dir = tempDir();
  try {
    const cfg = validateConfig({ dataDir: dir, prices: PRICES, projects: { web: { monthlyUsd: 1 } } });
    const ledger = new Ledger(dir);
    ledger.append({ ts: "2026-12-08T10:00:00.000Z", type: "request", project: "web", costNano: 1 });
    const now = new Date("2026-12-14T00:30:00Z");
    assert.deepEqual(writeMissingReports(cfg, ledger, now, { notBefore: Date.parse("2026-12-13T23:50:00Z") }), []);
    assert.equal(writeMissingReports(cfg, ledger, now, { notBefore: Infinity }).length, 1);
  } finally {
    removeDir(dir);
  }
});

test("too many requests at once get 503; long streams outlive the request timeout", async () => {
  const up = await upstream((req, res, body) => sse(res, [...Array(6).fill({ data: { choices: [{ index: 0, delta: { content: "a" } }] } }), { data: { choices: [], usage: { prompt_tokens: 1, completion_tokens: 6 } } }, { data: "[DONE]" }], { delay: 250 }));
  const g = await setup({ openai: up.url, defaults: { requestTimeoutMs: 1000, maxConcurrentRequests: 1 } });
  const first = post(g, "/p/web/v1/chat/completions", chat({ stream: true }));
  await waitFor(() => up.requests.length === 1);
  const second = await post(g, "/p/web/v1/chat/completions", chat({ stream: true }));
  assert.equal(second.status, 503);
  const text = await (await first).text();
  assert.match(text, /\[DONE\]/, "a 2 s stream is not cut by a 1 s request timeout");
});
