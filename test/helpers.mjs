// Test helpers: fake upstream servers and a proxy on a random local port.
// No test ever talks to a real provider; every key below is fake.

import { createServer } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../src/config.mjs";
import { createGuard, sha256Hex } from "../src/server.mjs";

export const FAKE_OPENAI_KEY = "sk-test-FAKE-openai-0000000000";
export const FAKE_ANTHROPIC_KEY = "sk-ant-test-FAKE-0000000000";
export const FAKE_SERVER_KEY = "sk-test-FAKE-server-held-111111";
export const PROJECT_TOKEN = "lcg_test-project-token-222222";
export const MEMBER_TOKENS = { sara: "lcg_test-member-sara-333", omar: "lcg_test-member-omar-444" };

const TMP_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), ".tmp");

export function tempDir() {
  mkdirSync(TMP_ROOT, { recursive: true });
  return mkdtempSync(join(TMP_ROOT, "t-"));
}

export function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/**
 * A fake HTTP upstream. `handler(req, res, body)` answers; every request is kept in
 * `requests` as { method, path, headers, body, json }.
 */
export async function fakeUpstream(handler) {
  const requests = [];
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString("utf8");
    let json = null;
    try {
      json = JSON.parse(body);
    } catch {
      /* not JSON */
    }
    const entry = { method: req.method, path: req.url, headers: req.headers, body, json, aborted: false };
    requests.push(entry);
    res.on("close", () => {
      if (!res.writableFinished) entry.aborted = true;
    });
    try {
      await handler(req, res, json, entry);
    } catch {
      res.destroy();
    }
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sse(res, events, { delay = 0 } = {}) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  return (async () => {
    for (const e of events) {
      if (delay) await sleep(delay);
      if (res.destroyed) return;
      res.write(typeof e === "string" ? e : `${e.event ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`);
    }
    res.end();
  })();
}

export function json(res, status, obj, headers = {}) {
  const text = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(text);
}

/** OpenAI-style answer with usage. */
export function openaiAnswer(model, text, usage) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage,
  };
}

/** OpenAI streaming events; the usage chunk is sent only if the request asked for it. */
export function openaiStream(model, words, usage, includeUsage) {
  const ev = words.map((w) => ({ data: { id: "c1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: w }, finish_reason: null }] } }));
  ev.push({ data: { id: "c1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] } });
  if (includeUsage) ev.push({ data: { id: "c1", object: "chat.completion.chunk", model, choices: [], usage } });
  ev.push({ data: "[DONE]" });
  return ev;
}

/** Anthropic streaming events with cumulative usage in message_delta. */
export function anthropicStream(model, words, { input = 10, output = 5, cacheRead = 0, cacheWrite = 0 } = {}) {
  const ev = [
    { event: "message_start", data: { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], usage: { input_tokens: input, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: 1 } } } },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { event: "ping", data: { type: "ping" } },
  ];
  for (const w of words) ev.push({ event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: w } } });
  ev.push({ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } });
  ev.push({ event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: Math.max(1, output - 2) } } });
  ev.push({ event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: output } } });
  ev.push({ event: "message_stop", data: { type: "message_stop" } });
  return ev;
}

/** Read an SSE response body into parsed data objects. */
export async function readSse(res) {
  const text = await res.text();
  return text
    .split(/\n\n/)
    .map((b) => b.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n"))
    .filter(Boolean)
    .map((d) => (d === "[DONE]" ? d : JSON.parse(d)));
}

export const PRICES = {
  "gpt-test": { input: 1, output: 4, cachedInput: 0.5 },
  "claude-test-*": { input: 3, output: 15, cacheWrite: 3.75, cachedInput: 0.3 },
};

/** Build a config around the given fake upstream URLs and start a proxy. */
export async function startGuard({ openai, anthropic, ollama, projects, ollamaShare, env = {}, defaults, dataDir } = {}) {
  dataDir ??= tempDir();
  const raw = {
    listen: { host: "127.0.0.1", port: 0 },
    dataDir,
    upstreams: {},
    prices: PRICES,
    defaults,
    projects: projects ?? { web: { monthlyUsd: 10 } },
  };
  if (openai) raw.upstreams.openai = { baseUrl: `${openai}/v1`, apiKeyEnv: "TEST_OPENAI_KEY" };
  if (anthropic) raw.upstreams.anthropic = { baseUrl: anthropic, apiKeyEnv: "TEST_ANTHROPIC_KEY" };
  if (ollama) raw.upstreams.ollama = { baseUrl: ollama };
  if (ollamaShare) raw.ollamaShare = ollamaShare;
  const cfg = validateConfig(raw, dataDir);
  const logs = [];
  const guard = createGuard(cfg, { env, log: (l) => logs.push(l), reports: false });
  const addr = await guard.listen();
  return {
    guard,
    cfg,
    logs,
    dataDir,
    url: `http://127.0.0.1:${addr.port}`,
    async close() {
      await guard.close();
    },
  };
}

export function tokenAuth(token) {
  return { tokenSha256: sha256Hex(token) };
}

/** Wait until `fn()` is true (polling), or fail after `ms`. */
export async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(10);
  }
  throw new Error("waitFor timed out");
}
