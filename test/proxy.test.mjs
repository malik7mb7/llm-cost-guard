// End-to-end tests: client -> proxy -> fake upstream. No real provider is contacted.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { usdToNano } from "../src/money.mjs";
import { inputTokensUpperBound } from "../src/request.mjs";
import {
  FAKE_ANTHROPIC_KEY, FAKE_OPENAI_KEY, FAKE_SERVER_KEY, MEMBER_TOKENS, PROJECT_TOKEN,
  anthropicStream, fakeUpstream, json, openaiAnswer, openaiStream, readSse, removeDir, sleep, sse, startGuard, tempDir, tokenAuth, waitFor,
} from "./helpers.mjs";

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

/** Ledger lines, without the "reserve" lines unless `all` is set. */
function ledgerOf(g, { all = false } = {}) {
  const f = join(g.dataDir, "ledger.jsonl");
  if (!existsSync(f)) return [];
  const lines = readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return all ? lines : lines.filter((r) => r.type !== "reserve");
}

async function setup(opts) {
  const g = await startGuard(opts);
  cleanup.push(async () => {
    await g.close();
    removeDir(g.dataDir);
  });
  return g;
}

async function upstream(handler) {
  const u = await fakeUpstream(handler);
  cleanup.push(() => u.close());
  return u;
}

function postOpenAI(g, body, { project = "web", key = FAKE_OPENAI_KEY, headers = {} } = {}) {
  return fetch(`${g.url}/p/${project}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: JSON.stringify(body),
  });
}

function postAnthropic(g, body, { project = "web", key = FAKE_ANTHROPIC_KEY, headers = {} } = {}) {
  return fetch(`${g.url}/p/${project}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}), ...headers },
    body: JSON.stringify(body),
  });
}

const chat = (extra = {}) => ({ model: "gpt-test", max_tokens: 100, messages: [{ role: "user", content: "Hello" }], ...extra });

// ---------- OpenAI-compatible ----------

test("openai: non-streaming request is forwarded, metered and logged without the key", async () => {
  const up = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "Hi", { prompt_tokens: 1000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 400 } })));
  const g = await setup({ openai: up.url });
  const res = await postOpenAI(g, chat());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cost-guard-route"), "upstream");
  const body = await res.json();
  assert.equal(body.choices[0].message.content, "Hi");
  // Passthrough: the client's own key reaches the upstream.
  assert.equal(up.requests[0].headers.authorization, `Bearer ${FAKE_OPENAI_KEY}`);
  assert.equal(up.requests[0].path, "/v1/chat/completions");
  const [rec] = ledgerOf(g);
  // 600 input at $1/M + 400 cached at $0.5/M + 500 output at $4/M
  assert.equal(rec.costNano, usdToNano((600 * 1 + 400 * 0.5 + 500 * 4) / 1e6));
  assert.equal(rec.estimated, false);
  assert.equal(rec.route, "upstream");
  assert.equal(g.guard.budget.state("web").monthSpent, rec.costNano);
  assert.equal(g.guard.budget.openReservations, 0);
});

test("openai: a missing output limit is added so the worst case is bounded", async () => {
  const up = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "x", { prompt_tokens: 1, completion_tokens: 1 })));
  const g = await setup({ openai: up.url, defaults: { maxOutputTokens: 321 } });
  const res = await postOpenAI(g, { model: "gpt-test", messages: [{ role: "user", content: "x" }] });
  assert.equal(res.status, 200);
  assert.equal(up.requests[0].json.max_completion_tokens, 321);
});

test("openai: streaming adds include_usage upstream and hides the usage chunk from the client", async () => {
  const up = await upstream((req, res, body) => sse(res, openaiStream(body.model, ["Hel", "lo"], { prompt_tokens: 20, completion_tokens: 2 }, body.stream_options?.include_usage)));
  const g = await setup({ openai: up.url });
  const res = await postOpenAI(g, chat({ stream: true }));
  assert.equal(res.status, 200);
  const events = await readSse(res);
  assert.equal(up.requests[0].json.stream_options.include_usage, true);
  assert.ok(events.every((e) => e === "[DONE]" || e.choices.length > 0), "no usage-only chunk for a client that did not ask");
  assert.equal(events.at(-1), "[DONE]");
  const [rec] = ledgerOf(g);
  assert.equal(rec.input, 20);
  assert.equal(rec.output, 2);
  assert.equal(rec.costNano, usdToNano((20 * 1 + 2 * 4) / 1e6));
  assert.equal(rec.estimated, false);
});

test("openai: streaming keeps the usage chunk when the client asked for it", async () => {
  const up = await upstream((req, res, body) => sse(res, openaiStream(body.model, ["a"], { prompt_tokens: 5, completion_tokens: 1 }, body.stream_options?.include_usage)));
  const g = await setup({ openai: up.url });
  const res = await postOpenAI(g, chat({ stream: true, stream_options: { include_usage: true } }));
  const events = await readSse(res);
  assert.ok(events.some((e) => e !== "[DONE]" && e.usage && e.choices.length === 0));
});

test("openai: a stream cut before usage is charged the worst case and marked estimated", async () => {
  const up = await upstream(async (req, res, body) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "part" } }] })}\n\n`);
    await sleep(20);
    res.destroy();
  });
  const g = await setup({ openai: up.url });
  const req = chat({ stream: true });
  const res = await postOpenAI(g, req);
  await res.text().catch(() => {});
  await waitFor(() => ledgerOf(g).length === 1);
  const [rec] = ledgerOf(g);
  assert.equal(rec.estimated, true);
  const sent = { ...req, stream_options: { include_usage: true } };
  const worst = usdToNano((inputTokensUpperBound(sent) * 1 + 100 * 4) / 1e6);
  assert.ok(Math.abs(rec.costNano - worst) <= 2, `${rec.costNano} vs ${worst}`);
  assert.equal(g.guard.budget.openReservations, 0);
});

test("openai: when the client disconnects mid-stream the upstream request is aborted", async () => {
  const up = await upstream((req, res, body) => sse(res, openaiStream(body.model, Array(50).fill("w"), { prompt_tokens: 5, completion_tokens: 50 }, true), { delay: 20 }));
  const g = await setup({ openai: up.url });
  const ac = new AbortController();
  const res = await postOpenAI(g, chat({ stream: true }), {});
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel();
  ac.abort();
  await waitFor(() => up.requests[0].aborted === true);
  await waitFor(() => ledgerOf(g).length === 1);
  assert.equal(ledgerOf(g)[0].estimated, true);
  assert.equal(g.guard.budget.openReservations, 0);
});

test("openai: upstream errors are passed through and cost nothing", async () => {
  const up = await upstream((req, res) => json(res, 401, { error: { message: "bad key", type: "invalid_request_error" } }));
  const g = await setup({ openai: up.url });
  const res = await postOpenAI(g, chat());
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error.message, "bad key");
  assert.equal(ledgerOf(g)[0].costNano, 0);
  assert.equal(g.guard.budget.state("web").monthSpent, 0);
});

test("openai: an unreachable upstream gives 502 and costs nothing", async () => {
  const up = await upstream(() => {});
  const dead = up.url;
  await up.close();
  const g = await setup({ openai: dead });
  const res = await postOpenAI(g, chat());
  assert.equal(res.status, 502);
  assert.equal(ledgerOf(g)[0].costNano, 0);
});

test("unknown model is rejected before anything goes upstream", async () => {
  const up = await upstream((req, res) => json(res, 200, {}));
  const g = await setup({ openai: up.url });
  const res = await postOpenAI(g, chat({ model: "no-price-model" }));
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /No price/);
  assert.equal(up.requests.length, 0);
  assert.equal(ledgerOf(g)[0].type, "rejected");
});

test("bad requests: unknown project, unknown path, bad JSON, no key, GET", async () => {
  const up = await upstream((req, res) => json(res, 200, {}));
  const g = await setup({ openai: up.url });
  assert.equal((await postOpenAI(g, chat(), { project: "nope" })).status, 404);
  assert.equal((await postOpenAI(g, chat(), { project: "%E0%A4%A" })).status, 404);
  assert.equal((await fetch(`${g.url}/p/web/v1/embeddings`, { method: "POST", body: "{}" })).status, 404);
  assert.equal((await fetch(`${g.url}/p/web/v1/responses`, { method: "POST", body: "{}" })).status, 404);
  assert.equal((await fetch(`${g.url}/p/web/v1/chat/completions`, { method: "POST", headers: { authorization: "Bearer x" }, body: "{not json" })).status, 400);
  assert.equal((await postOpenAI(g, chat(), { key: null })).status, 401);
  assert.equal((await fetch(`${g.url}/p/web/v1/chat/completions`, { headers: { authorization: "Bearer x" } })).status, 405);
  assert.equal((await fetch(`${g.url}/p/web/v1/chat/completions`, { method: "POST", headers: { authorization: "Bearer x" }, body: "{}" })).status, 400);
  assert.equal(up.requests.length, 0);
});

test("request bodies over the size limit are refused", async () => {
  const up = await upstream((req, res) => json(res, 200, {}));
  const g = await setup({ openai: up.url, defaults: { maxBodyBytes: 2048 } });
  const res = await postOpenAI(g, chat({ messages: [{ role: "user", content: "x".repeat(5000) }] }));
  assert.equal(res.status, 413);
  assert.equal(up.requests.length, 0);
});

// ---------- Anthropic ----------

test("anthropic: streaming usage uses message_start and the last cumulative message_delta", async () => {
  const up = await upstream((req, res, body) => sse(res, anthropicStream(body.model, ["Hel", "lo"], { input: 100, output: 40, cacheRead: 1000, cacheWrite: 200 })));
  const g = await setup({ anthropic: up.url });
  const res = await postAnthropic(g, { model: "claude-test-1", max_tokens: 64, stream: true, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /event: message_stop/);
  assert.equal(up.requests[0].headers["x-api-key"], FAKE_ANTHROPIC_KEY);
  assert.equal(up.requests[0].headers["anthropic-version"], "2023-06-01");
  assert.equal(up.requests[0].path, "/v1/messages");
  const [rec] = ledgerOf(g);
  assert.deepEqual([rec.input, rec.output, rec.cacheRead, rec.cacheWrite], [100, 40, 1000, 200]);
  assert.equal(rec.costNano, usdToNano((100 * 3 + 40 * 15 + 1000 * 0.3 + 200 * 3.75) / 1e6));
  assert.equal(rec.estimated, false);
});

test("anthropic passthrough keeps a Bearer token in the Authorization header", async () => {
  const up = await upstream((req, res, body) => json(res, 200, { id: "m", type: "message", model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
  const g = await setup({ anthropic: up.url });
  const res = await postAnthropic(g, { model: "claude-test-1", max_tokens: 10, messages: [{ role: "user", content: "Hi" }] }, { key: null, headers: { authorization: `Bearer ${FAKE_ANTHROPIC_KEY}` } });
  assert.equal(res.status, 200);
  assert.equal(up.requests[0].headers.authorization, `Bearer ${FAKE_ANTHROPIC_KEY}`);
  assert.equal(up.requests[0].headers["x-api-key"], undefined);
});

test("anthropic: non-streaming usage and the error format on a cap block", async () => {
  const up = await upstream((req, res, body) => json(res, 200, { id: "m", type: "message", model: body.model, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 5 } }));
  const g = await setup({ anthropic: up.url, projects: { web: { monthlyUsd: 0.002 } } });
  const ok = await postAnthropic(g, { model: "claude-test-1", max_tokens: 10, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(ok.status, 200);
  const blocked = await postAnthropic(g, { model: "claude-test-1", max_tokens: 100000, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("x-should-retry"), "false");
  const err = await blocked.json();
  assert.equal(err.type, "error");
  assert.equal(err.error.type, "rate_limit_error");
  assert.match(err.error.message, /Spending cap reached/);
  assert.equal(up.requests.length, 1);
});

test("anthropic: an error event in the stream marks the cost as estimated", async () => {
  const up = await upstream((req, res, body) => sse(res, [anthropicStream(body.model, [])[0], { event: "error", data: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } }]));
  const g = await setup({ anthropic: up.url });
  const res = await postAnthropic(g, { model: "claude-test-1", max_tokens: 10, stream: true, messages: [{ role: "user", content: "Hi" }] });
  await res.text();
  await waitFor(() => ledgerOf(g).length === 1);
  assert.equal(ledgerOf(g)[0].estimated, true);
});

// ---------- the cap ----------

test("cap holds under many concurrent requests", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const up = await upstream(async (req, res, body) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await sleep(50);
    inFlight--;
    // The model uses every allowed output token: the real cost equals the reserved output part.
    json(res, 200, openaiAnswer(body.model, "x", { prompt_tokens: 10, completion_tokens: body.max_completion_tokens ?? body.max_tokens }));
  });
  const capUsd = 0.05;
  const g = await setup({ openai: up.url, projects: { web: { monthlyUsd: capUsd } } });
  const body = chat({ max_tokens: 1000 }); // worst case about 1000 * $4/M = $0.004 plus input
  const results = await Promise.all(Array.from({ length: 40 }, () => postOpenAI(g, body).then(async (r) => ({ status: r.status, body: await r.text() }))));
  const okCount = results.filter((r) => r.status === 200).length;
  const blocked = results.filter((r) => r.status === 429).length;
  assert.equal(okCount + blocked, 40);
  assert.ok(okCount >= 1 && blocked >= 1, `ok=${okCount} blocked=${blocked}`);
  assert.ok(maxInFlight > 1, "requests really ran at the same time");
  const spent = ledgerOf(g).filter((r) => r.type === "request").reduce((s, r) => s + r.costNano, 0);
  assert.ok(spent <= usdToNano(capUsd), `spent ${spent} > cap`);
  assert.equal(up.requests.length, okCount, "blocked requests never reached the upstream");
  assert.equal(g.guard.budget.openReservations, 0);
});

test("cap holds under concurrent streaming requests", async () => {
  const up = await upstream((req, res, body) => sse(res, openaiStream(body.model, ["a", "b", "c"], { prompt_tokens: 10, completion_tokens: body.max_completion_tokens ?? body.max_tokens }, true), { delay: 15 }));
  const capUsd = 0.02;
  const g = await setup({ openai: up.url, projects: { web: { monthlyUsd: capUsd } } });
  const results = await Promise.all(Array.from({ length: 30 }, () => postOpenAI(g, chat({ stream: true, max_tokens: 1000 })).then(async (r) => ({ status: r.status, text: await r.text() }))));
  const ok = results.filter((r) => r.status === 200);
  assert.ok(ok.length >= 1 && ok.length < 30);
  const spent = g.guard.budget.state("web").monthSpent;
  assert.ok(spent <= usdToNano(capUsd), `spent ${spent}`);
  assert.equal(ledgerOf(g).filter((r) => r.type === "request").length, ok.length);
});

test("daily cap blocks before the monthly cap", async () => {
  const up = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "x", { prompt_tokens: 1, completion_tokens: 1 })));
  const g = await setup({ openai: up.url, projects: { web: { monthlyUsd: 100, dailyUsd: 0.0001 } } });
  const res = await postOpenAI(g, chat({ max_tokens: 1000 }));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("x-cost-guard-blocked"), "daily cap");
  assert.equal(ledgerOf(g)[0].reason, "daily cap");
});

test("spending survives a restart (ledger replay)", async () => {
  const up = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "x", { prompt_tokens: 1000, completion_tokens: 1000 })));
  const dataDir = tempDir();
  cleanup.push(() => removeDir(dataDir));
  const g1 = await startGuard({ openai: up.url, dataDir });
  await (await postOpenAI(g1, chat())).text();
  const spent = g1.guard.budget.state("web").monthSpent;
  await g1.close();
  const g2 = await startGuard({ openai: up.url, dataDir });
  assert.equal(g2.guard.budget.state("web").monthSpent, spent);
  await g2.close();
});

test("a second proxy cannot use the same data folder", async () => {
  const dataDir = tempDir();
  cleanup.push(() => removeDir(dataDir));
  const g1 = await startGuard({ dataDir });
  try {
    await assert.rejects(startGuard({ dataDir }), /Another llm-cost-guard/);
  } finally {
    await g1.close();
  }
});

// ---------- token mode ----------

test("token project: wrong token is refused; right token uses the server key", async () => {
  const up = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "x", { prompt_tokens: 1, completion_tokens: 1 })));
  const g = await setup({ openai: up.url, env: { TEST_OPENAI_KEY: FAKE_SERVER_KEY }, projects: { web: { monthlyUsd: 1, auth: tokenAuth(PROJECT_TOKEN) } } });
  assert.equal((await postOpenAI(g, chat(), { key: "wrong" })).status, 401);
  assert.equal((await postOpenAI(g, chat(), { key: null })).status, 401);
  const ok = await postOpenAI(g, chat(), { key: PROJECT_TOKEN });
  assert.equal(ok.status, 200);
  assert.equal(up.requests.length, 1);
  assert.equal(up.requests[0].headers.authorization, `Bearer ${FAKE_SERVER_KEY}`);
  assert.ok(!JSON.stringify(up.requests[0].headers).includes(PROJECT_TOKEN), "project token is not sent upstream");
});

test("token project without the server key variable gives a clear 500", async () => {
  const up = await upstream((req, res) => json(res, 200, {}));
  const g = await setup({ openai: up.url, env: {}, projects: { web: { monthlyUsd: 1, auth: tokenAuth(PROJECT_TOKEN) } } });
  const res = await postOpenAI(g, chat(), { key: PROJECT_TOKEN });
  assert.equal(res.status, 500);
  assert.match((await res.json()).error.message, /TEST_OPENAI_KEY/);
  assert.equal(up.requests.length, 0);
});

// ---------- routing to the local model ----------

const routedProject = (extra = {}) => ({ web: { monthlyUsd: 1, routing: { localModel: "llama-local", models: ["gpt-test", "claude-test-1"], maxInputTokens: 200, maxOutputTokens: 256, ...extra } } });

test("routing: an easy request goes to Ollama, costs nothing and records the saving", async () => {
  const paid = await upstream((req, res) => json(res, 500, {}));
  const ollama = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "local hi", { prompt_tokens: 30, completion_tokens: 10 })));
  const g = await setup({ openai: paid.url, ollama: ollama.url, projects: routedProject() });
  const res = await postOpenAI(g, chat());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cost-guard-route"), "local");
  assert.equal((await res.json()).choices[0].message.content, "local hi");
  assert.equal(paid.requests.length, 0);
  assert.equal(ollama.requests[0].path, "/v1/chat/completions");
  assert.equal(ollama.requests[0].json.model, "llama-local");
  assert.equal(ollama.requests[0].headers.authorization, undefined, "the client's key is not sent to Ollama");
  const [rec] = ledgerOf(g);
  assert.equal(rec.route, "local");
  assert.equal(rec.costNano, 0);
  assert.equal(rec.savedNano, usdToNano((30 * 1 + 10 * 4) / 1e6));
  assert.equal(rec.servedModel, "llama-local");
});

test("routing: streaming to Ollama is counted and the usage chunk hidden", async () => {
  const ollama = await upstream((req, res, body) => sse(res, openaiStream(body.model, ["a", "b"], { prompt_tokens: 7, completion_tokens: 2 }, body.stream_options?.include_usage)));
  const g = await setup({ openai: "http://127.0.0.1:9", ollama: ollama.url, projects: routedProject() });
  const res = await postOpenAI(g, chat({ stream: true }));
  const events = await readSse(res);
  assert.ok(events.every((e) => e === "[DONE]" || e.choices.length > 0));
  assert.equal(ledgerOf(g)[0].output, 2);
});

test("routing: anthropic requests use Ollama's /v1/messages", async () => {
  const ollama = await upstream((req, res, body) => sse(res, anthropicStream(body.model, ["x"], { input: 8, output: 3 })));
  const g = await setup({ anthropic: "http://127.0.0.1:9", ollama: ollama.url, projects: routedProject() });
  const res = await postAnthropic(g, { model: "claude-test-1", max_tokens: 50, stream: true, messages: [{ role: "user", content: "Hi" }] });
  await res.text();
  assert.equal(ollama.requests[0].path, "/v1/messages");
  assert.equal(ollama.requests[0].headers["x-api-key"], undefined);
  const [rec] = ledgerOf(g);
  assert.equal(rec.route, "local");
  assert.equal(rec.input, 8);
});

test("routing: hard requests and opt-out headers go to the paid API", async () => {
  const paid = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "paid", { prompt_tokens: 1, completion_tokens: 1 })));
  const ollama = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "local", { prompt_tokens: 1, completion_tokens: 1 })));
  const g = await setup({ openai: paid.url, ollama: ollama.url, projects: routedProject() });
  assert.equal((await postOpenAI(g, chat({ tools: [{ type: "function", function: { name: "f" } }] }))).headers.get("x-cost-guard-route"), "upstream");
  assert.equal((await postOpenAI(g, chat({ max_tokens: 2000 }))).headers.get("x-cost-guard-route"), "upstream");
  assert.equal((await postOpenAI(g, chat(), { headers: { "x-cost-guard-route": "upstream" } })).headers.get("x-cost-guard-route"), "upstream");
  assert.equal(ollama.requests.length, 0);
  assert.equal(paid.requests.length, 3);
});

test("routing: if Ollama fails, the request falls back to the paid API under the cap", async () => {
  const paid = await upstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "paid", { prompt_tokens: 1, completion_tokens: 1 })));
  const ollama = await upstream((req, res) => json(res, 404, { error: "model not found" }));
  const g = await setup({ openai: paid.url, ollama: ollama.url, projects: routedProject() });
  const res = await postOpenAI(g, chat());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cost-guard-route"), "fallback");
  const [rec] = ledgerOf(g);
  assert.equal(rec.route, "fallback");
  assert.match(rec.reason, /404/);
  assert.ok(rec.costNano > 0);
});

test("routing: with fallback off, an Ollama failure is a 502", async () => {
  const paid = await upstream((req, res) => json(res, 200, {}));
  const g = await setup({ openai: paid.url, ollama: "http://127.0.0.1:9", projects: routedProject({ fallback: false }) });
  const res = await postOpenAI(g, chat());
  assert.equal(res.status, 502);
  assert.equal(paid.requests.length, 0);
});

// ---------- shared Ollama ----------

function ollamaChatAnswer(res, { delay = 0 } = {}) {
  return (async () => {
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.write(`${JSON.stringify({ message: { content: "a" }, done: false })}\n`);
    if (delay) await sleep(delay);
    res.end(`${JSON.stringify({ done: true, prompt_eval_count: 11, eval_count: 22 })}\n`);
  })();
}

const share = (extra = {}) => ({ maxConcurrent: 1, maxQueue: 10, members: { sara: tokenAuth(MEMBER_TOKENS.sara), omar: tokenAuth(MEMBER_TOKENS.omar) }, ...extra });

function ollamaPost(g, path, body, token) {
  return fetch(`${g.url}/ollama${path}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
}

test("ollama share: members need a token; admin endpoints are blocked", async () => {
  const ollama = await upstream((req, res) => ollamaChatAnswer(res));
  const g = await setup({ ollama: ollama.url, ollamaShare: share() });
  assert.equal((await ollamaPost(g, "/api/chat", { model: "m" }, null)).status, 401);
  assert.equal((await ollamaPost(g, "/api/chat", { model: "m" }, "wrong")).status, 401);
  assert.equal((await ollamaPost(g, "/api/pull", { model: "m" }, MEMBER_TOKENS.sara)).status, 403);
  assert.equal((await ollamaPost(g, "/api/delete", { model: "m" }, MEMBER_TOKENS.sara)).status, 403);
  assert.equal((await fetch(`${g.url}/ollama/api/delete`, { method: "DELETE", headers: { authorization: `Bearer ${MEMBER_TOKENS.sara}` } })).status, 403);
  assert.equal(ollama.requests.length, 0);
});

test("ollama share: tokens are counted per member and never forwarded", async () => {
  const ollama = await upstream((req, res) => ollamaChatAnswer(res));
  const g = await setup({ ollama: ollama.url, ollamaShare: share() });
  const res = await ollamaPost(g, "/api/chat", { model: "llama-local", messages: [{ role: "user", content: "hi" }] }, MEMBER_TOKENS.sara);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /"done":true/);
  assert.equal(ollama.requests[0].headers.authorization, undefined);
  const [rec] = ledgerOf(g);
  assert.deepEqual([rec.member, rec.input, rec.output, rec.route, rec.model], ["sara", 11, 22, "share", "llama-local"]);
});

test("ollama share: GET endpoints work without queueing", async () => {
  const ollama = await upstream((req, res) => json(res, 200, { models: [{ name: "llama-local" }] }));
  const g = await setup({ ollama: ollama.url, ollamaShare: share() });
  const res = await fetch(`${g.url}/ollama/api/tags`, { headers: { authorization: `Bearer ${MEMBER_TOKENS.omar}` } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).models[0].name, "llama-local");
});

test("ollama share: one request at a time, fair order, 503 when the queue is full", async () => {
  let running = 0;
  let maxRunning = 0;
  const order = [];
  let openGate;
  const gate = new Promise((r) => (openGate = r));
  const ollama = await upstream(async (req, res, body) => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    order.push(body.tag);
    if (body.tag === "s1") await gate; // hold the machine busy while the others queue
    await ollamaChatAnswer(res, { delay: 5 });
    running--;
  });
  const g = await setup({ ollama: ollama.url, ollamaShare: share({ maxQueue: 3, memberMaxWaiting: 3 }) });
  const first = ollamaPost(g, "/api/chat", { model: "m", tag: "s1" }, MEMBER_TOKENS.sara);
  await waitFor(() => ollama.requests.length === 1);
  const s2 = ollamaPost(g, "/api/chat", { model: "m", tag: "s2" }, MEMBER_TOKENS.sara);
  await waitFor(() => g.guard.ollamaQueue.waiting === 1);
  const s3 = ollamaPost(g, "/api/chat", { model: "m", tag: "s3" }, MEMBER_TOKENS.sara);
  await waitFor(() => g.guard.ollamaQueue.waiting === 2);
  const o1 = ollamaPost(g, "/api/chat", { model: "m", tag: "o1" }, MEMBER_TOKENS.omar);
  await waitFor(() => g.guard.ollamaQueue.waiting === 3);
  const full = await ollamaPost(g, "/api/chat", { model: "m", tag: "x" }, MEMBER_TOKENS.omar);
  assert.equal(full.status, 503);
  openGate();
  const all = await Promise.all([first, s2, s3, o1]);
  for (const r of all) {
    assert.equal(r.status, 200);
    await r.text();
  }
  assert.equal(maxRunning, 1);
  assert.deepEqual(order, ["s1", "s2", "o1", "s3"]);
  assert.equal(ledgerOf(g).filter((r) => r.type === "blocked" && r.reason === "queue full").length, 1);
});

test("ollama share: a member who leaves while queued gives up the place", async () => {
  let openGate;
  const gate = new Promise((r) => (openGate = r));
  const ollama = await upstream(async (req, res, body) => {
    if (body.tag === "busy") await gate;
    await ollamaChatAnswer(res);
  });
  const g = await setup({ ollama: ollama.url, ollamaShare: share() });
  const busy = ollamaPost(g, "/api/chat", { model: "m", tag: "busy" }, MEMBER_TOKENS.sara);
  await waitFor(() => ollama.requests.length === 1);
  const ac = new AbortController();
  const leaving = fetch(`${g.url}/ollama/api/chat`, { method: "POST", signal: ac.signal, headers: { authorization: `Bearer ${MEMBER_TOKENS.omar}` }, body: JSON.stringify({ model: "m", tag: "gone" }) }).catch(() => "aborted");
  await waitFor(() => g.guard.ollamaQueue.waiting === 1);
  ac.abort();
  assert.equal(await leaving, "aborted");
  await waitFor(() => g.guard.ollamaQueue.waiting === 0);
  openGate();
  await (await busy).text();
  assert.equal(ollama.requests.length, 1, "the request that left never reached Ollama");
});

test("local routing and members share the same Ollama queue", async () => {
  const ollama = await upstream(async (req, res, body) => {
    await sleep(30);
    json(res, 200, openaiAnswer(body.model, "x", { prompt_tokens: 1, completion_tokens: 1 }));
  });
  const g = await setup({ openai: "http://127.0.0.1:9", ollama: ollama.url, projects: routedProject(), ollamaShare: share({ maxQueue: 0 }) });
  const a = postOpenAI(g, chat());
  await waitFor(() => ollama.requests.length === 1);
  // The queue is full (size 0) while the first request runs: a member is turned away.
  const b = await ollamaPost(g, "/v1/chat/completions", { model: "m", messages: [] }, MEMBER_TOKENS.sara);
  assert.equal(b.status, 503);
  assert.equal((await a).status, 200);
});

// ---------- status, health, secrets ----------

test("healthz and status", async () => {
  const g = await setup({});
  assert.equal(await (await fetch(`${g.url}/healthz`)).text(), "ok\n");
  const s = await (await fetch(`${g.url}/status`)).json();
  assert.equal(s.projects.web.monthCapUsd, 10);
  assert.equal(s.projects.web.remainingUsd, 10);
  assert.equal((await fetch(`${g.url}/nothing`)).status, 404);
});

test("no key or token is ever written to the ledger, logs or reports", async () => {
  const { buildReport, renderJson, renderMarkdown, isoWeek } = await import("../src/report.mjs");
  const paid = await upstream((req, res, body) => (body.stream ? sse(res, openaiStream(body.model, ["a"], { prompt_tokens: 3, completion_tokens: 1 }, true)) : json(res, 200, openaiAnswer(body.model, "x", { prompt_tokens: 3, completion_tokens: 1 }))));
  const anth = await upstream((req, res, body) => sse(res, anthropicStream(body.model, ["x"])));
  const ollama = await upstream((req, res) => ollamaChatAnswer(res));
  const g = await setup({
    openai: paid.url,
    anthropic: anth.url,
    ollama: ollama.url,
    env: { TEST_OPENAI_KEY: FAKE_SERVER_KEY, TEST_ANTHROPIC_KEY: FAKE_SERVER_KEY },
    projects: { web: { monthlyUsd: 1 }, team: { monthlyUsd: 1, auth: tokenAuth(PROJECT_TOKEN) }, tiny: { monthlyUsd: 0 } },
    ollamaShare: share(),
  });
  await (await postOpenAI(g, chat())).text();
  await (await postOpenAI(g, chat({ stream: true }))).text();
  await (await postOpenAI(g, chat(), { project: "team", key: PROJECT_TOKEN })).text();
  await (await postOpenAI(g, chat(), { project: "team", key: "lcg_wrong-token-guess" })).text();
  await (await postOpenAI(g, chat(), { project: "tiny" })).text();
  await (await postAnthropic(g, { model: "claude-test-1", max_tokens: 5, stream: true, messages: [{ role: "user", content: "hi" }] })).text();
  await (await ollamaPost(g, "/api/chat", { model: "m" }, MEMBER_TOKENS.sara)).text();
  await (await ollamaPost(g, "/api/chat", { model: "m" }, "lcg_wrong-member")).text();
  const records = g.guard.ledger.read();
  const rep = buildReport(g.cfg, records, isoWeek(new Date()));
  const everything = [
    readFileSync(join(g.dataDir, "ledger.jsonl"), "utf8"),
    g.logs.join("\n"),
    renderMarkdown(rep),
    renderJson(rep),
    JSON.stringify(g.guard.status()),
    readdirSync(g.dataDir).join(" "),
  ].join("\n");
  for (const secret of [FAKE_OPENAI_KEY, FAKE_ANTHROPIC_KEY, FAKE_SERVER_KEY, PROJECT_TOKEN, MEMBER_TOKENS.sara, "lcg_wrong-token-guess", "lcg_wrong-member", "Hello"]) {
    assert.ok(!everything.includes(secret), `found "${secret}"`);
  }
  assert.ok(records.length >= 6);
});
