// Unknown config keys, the Host check, output limits at the proxy, per-model image allowance,
// monthly ledger files and the lock owner (release 0.1.1).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateConfig } from "../src/config.mjs";
import { Ledger } from "../src/ledger.mjs";
import { DEFAULT_MEDIA_TOKENS } from "../src/request.mjs";
import { hostIsLocal } from "../src/server.mjs";
import { fakeUpstream, json, openaiAnswer, removeDir, startGuard, tempDir, waitFor } from "./helpers.mjs";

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

async function upstream() {
  const u = await fakeUpstream((req, res, body) => json(res, 200, openaiAnswer(body.model, "ok", { prompt_tokens: 3, completion_tokens: 2 })));
  cleanup.push(() => u.close());
  return u;
}

const base = () => ({ upstreams: { openai: { baseUrl: "http://127.0.0.1:1/v1" } }, prices: { m: { input: 1, output: 2 } }, projects: { web: { monthlyUsd: 5 } } });

// ---------- LCG-05: unknown keys ----------

test("config: unknown keys are refused at every level, with the nearest valid name", () => {
  const cases = [
    [(c) => (c.projets = {}), /projets: unknown key \(did you mean "projects"\?\)/],
    [(c) => (c.listen = { host: "127.0.0.1", prot: 1 }), /listen\.prot: unknown key \(did you mean "port"\?\)/],
    [(c) => (c.upstreams.openai.apikeyEnv = "X"), /upstreams\.openai\.apikeyEnv: unknown key \(did you mean "apiKeyEnv"\?\)/],
    [(c) => (c.prices.m.cacheInput = 1), /prices\.m\.cacheInput: unknown key \(did you mean "cachedInput"\?\)/],
    [(c) => (c.defaults = { maxOutputTokns: 10 }), /defaults\.maxOutputTokns: unknown key \(did you mean "maxOutputTokens"\?\)/],
    [(c) => (c.projects.web.dailyUSD = 1), /projects\.web\.dailyUSD: unknown key \(did you mean "dailyUsd"\?\)/],
    [(c) => (c.projects.web.routting = {}), /projects\.web\.routting: unknown key \(did you mean "routing"\?\)/],
    [(c) => ((c.upstreams.ollama = { baseUrl: "http://127.0.0.1:2" }), (c.projects.web.routing = { localModel: "l", maxInputToken: 5 })), /projects\.web\.routing\.maxInputToken: unknown key/],
    [(c) => ((c.upstreams.ollama = { baseUrl: "http://127.0.0.1:2" }), (c.ollamaShare = { members: { a: { tokenSha256: "a".repeat(64) } }, maxQeue: 3 })), /ollamaShare\.maxQeue: unknown key \(did you mean "maxQueue"\?\)/],
    [(c) => (c.projects.web.auth = { tokenSha256: "a".repeat(64), token: "x" }), /projects\.web\.auth\.token: unknown key/],
  ];
  for (const [change, re] of cases) {
    const c = base();
    change(c);
    assert.throws(() => validateConfig(c), re);
  }
});

test("config: new fields mediaTokens per price, pdfPageTextTokens and outputLimitField", () => {
  const c = base();
  c.prices.m.mediaTokens = 1568;
  c.defaults = { pdfPageTextTokens: 5000 };
  c.upstreams.openai.outputLimitField = "max_tokens";
  const v = validateConfig(c);
  assert.equal(v.prices.m.mediaTokens, 1568);
  assert.equal(v.defaults.pdfPageTextTokens, 5000);
  assert.equal(v.defaults.mediaTokens, DEFAULT_MEDIA_TOKENS);
  assert.equal(v.upstreams.openai.outputLimitField, "max_tokens");
  c.upstreams.openai.outputLimitField = "max_output";
  assert.throws(() => validateConfig(c), /outputLimitField must be/);
});

// ---------- LCG-06: Host check ----------

test("hostIsLocal accepts names of this machine only", () => {
  for (const h of ["localhost", "localhost:8787", "127.0.0.1:8787", "127.9.9.9", "[::1]:8787", "[::1]", undefined]) assert.equal(hostIsLocal(h), true, String(h));
  for (const h of ["evil.example", "evil.example:8787", "localhost.evil.example", "127.0.0.1.evil.example", "192.168.1.5:8787", ""]) assert.equal(hostIsLocal(h), false, h);
});

function getWithHost(url, path, host) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path, method: "GET", headers: { host } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}

test("a proxy on a loopback address refuses a foreign Host header (DNS rebinding)", async () => {
  const g = await setup({});
  assert.equal(await getWithHost(g.url, "/status", "evil.example:8787"), 403);
  assert.equal(await getWithHost(g.url, "/healthz", "evil.example"), 403);
  assert.equal(await getWithHost(g.url, "/status", `localhost:${new URL(g.url).port}`), 200);
  assert.equal(await getWithHost(g.url, "/healthz", "127.0.0.1"), 200);
});

// ---------- LCG-08: output limits ----------

function post(g, body) {
  return fetch(`${g.url}/p/web/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer sk-test-FAKE-x" }, body: JSON.stringify(body) });
}

test("a non-integer output limit gets 400 and nothing goes upstream", async () => {
  const up = await upstream();
  const g = await setup({ openai: up.url });
  for (const bad of [{ max_tokens: 1.5 }, { max_completion_tokens: -1 }, { max_tokens: "100" }]) {
    const res = await post(g, { model: "gpt-test", messages: [{ role: "user", content: "hi" }], ...bad });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error.message, /whole number above 0/);
  }
  assert.equal(up.requests.length, 0);
});

test("outputLimitField max_tokens: the limit is sent in max_tokens", async () => {
  const up = await upstream();
  const dataDir = tempDir();
  const raw = { listen: { host: "127.0.0.1", port: 0 }, dataDir, upstreams: { openai: { baseUrl: `${up.url}/v1`, outputLimitField: "max_tokens" } }, prices: { "gpt-test": { input: 1, output: 4 } }, defaults: { maxOutputTokens: 77 }, projects: { web: { monthlyUsd: 10 } } };
  const { createGuard } = await import("../src/server.mjs");
  const guard = createGuard(validateConfig(raw, dataDir), { log: () => {}, reports: false });
  const addr = await guard.listen();
  cleanup.push(async () => {
    await guard.close().catch(() => {});
    removeDir(dataDir);
  });
  const res = await post({ url: `http://127.0.0.1:${addr.port}` }, { model: "gpt-test", messages: [{ role: "user", content: "hi" }] });
  assert.equal(res.status, 200);
  assert.equal(up.requests[0].json.max_tokens, 77);
  assert.equal(up.requests[0].json.max_completion_tokens, undefined);
});

// ---------- LCG-03 at the proxy ----------

test("price-changing fields are refused at the proxy before anything goes upstream", async () => {
  const up = await upstream();
  const g = await setup({ openai: up.url });
  const res = await post(g, { model: "gpt-test", max_tokens: 5, modalities: ["text", "audio"], audio: { voice: "alloy", format: "wav" }, messages: [{ role: "user", content: "hi" }] });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /audio/);
  assert.equal(up.requests.length, 0);
});

// ---------- LCG-04: per-model image allowance ----------

test("the reservation for an image uses the price entry's mediaTokens, else the default", async () => {
  const up = await upstream();
  const image = { model: "gpt-test", max_tokens: 1, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }] };
  // $1 per million input tokens: 48,200 tokens reserve about $0.048, more than the $0.04 cap.
  const g = await setup({ openai: up.url, projects: { web: { monthlyUsd: 0.04 } } });
  assert.equal((await post(g, image)).status, 429);
  const dataDir = tempDir();
  const g2 = await startGuard({ openai: up.url, dataDir, projects: { web: { monthlyUsd: 0.04 } } });
  cleanup.push(async () => {
    await g2.close().catch(() => {});
    removeDir(dataDir);
  });
  g2.cfg.prices["gpt-test"].mediaTokens = 1568;
  assert.equal((await post(g2, image)).status, 200);
});

// ---------- LCG-07: monthly files and the lock owner ----------

test("the ledger writes one file per month and reads only the months asked for", () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "ledger.jsonl"), JSON.stringify({ ts: "2026-10-03T00:00:00Z", type: "request", project: "p", costNano: 1 }) + "\n");
    const l = new Ledger(dir);
    l.append({ ts: "2026-11-30T23:59:59Z", type: "request", project: "p", costNano: 2 });
    l.append({ ts: "2026-12-01T00:00:00Z", type: "request", project: "p", costNano: 3 });
    l.unlock();
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("ledger-")).sort(), ["ledger-2026-11.jsonl", "ledger-2026-12.jsonl"]);
    assert.deepEqual(l.read().map((r) => r.costNano), [1, 2, 3]);
    // The 0.1.0 file is always read; month files only from the month of `since`.
    assert.deepEqual(l.read({ since: new Date("2026-12-15T00:00:00Z") }).map((r) => r.costNano), [1, 3]);
  } finally {
    removeDir(dir);
  }
});

test("unlock does not remove a lock that another proxy took over", () => {
  const dir = tempDir();
  try {
    const l = new Ledger(dir);
    l.lock();
    writeFileSync(l.lockFile, "99999 another-owner");
    l.unlock();
    assert.equal(existsSync(l.lockFile), true);
    assert.equal(readFileSync(l.lockFile, "utf8"), "99999 another-owner");
    const own = new Ledger(join(dir, "b"));
    own.lock();
    own.unlock();
    assert.equal(existsSync(own.lockFile), false);
  } finally {
    removeDir(dir);
  }
});

test("a restarted proxy counts this month's spending from the month file", async () => {
  const up = await upstream();
  const g = await setup({ openai: up.url });
  assert.equal((await post(g, { model: "gpt-test", max_tokens: 5, messages: [{ role: "user", content: "hi" }] })).status, 200);
  await waitFor(() => g.guard.ledger.read().some((r) => r.type === "request"));
  const spent = g.guard.status().projects.web.monthSpentUsd;
  await g.close();
  const g2 = await startGuard({ openai: up.url, dataDir: g.dataDir });
  try {
    assert.equal(g2.guard.status().projects.web.monthSpentUsd, spent);
    assert.ok(spent > 0);
  } finally {
    await g2.close();
  }
});
