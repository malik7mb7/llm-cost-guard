// The proxy server.
//
//   POST /p/<project>/v1/chat/completions   OpenAI-compatible, metered and capped
//   POST /p/<project>/v1/messages           Anthropic, metered and capped
//   ANY  /ollama/<allowed path>             shared Ollama, token per member, fair queue
//   GET  /healthz                           "ok"
//   GET  /status                            spend per project (from this machine only)
//
// Keys and tokens are only ever placed in upstream request headers. They are never
// logged, written to the ledger or reports, or echoed in error messages.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Agent as HttpAgent, createServer, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { once } from "node:events";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { Budget } from "./budget.mjs";
import { isLoopback } from "./config.mjs";
import { Ledger, effectiveRecords, safeText } from "./ledger.mjs";
import { findPrice, formatUsd, nanoToUsd, usageCost, worstCaseCost } from "./money.mjs";
import { FairQueue, QueueFullError } from "./queue.mjs";
import { choiceCount, classify, ensureMaxOutput, externalInputs, inputTokensUpperBound, outputLimitProblem, unpriceableField } from "./request.mjs";
import { NdjsonTracker, SseSplitter, StreamTracker, parseSseBlock, usageFromJson } from "./usage.mjs";
import { writeMissingReports } from "./report.mjs";

const CHAT_PATH_RE = /^\/p\/([^/]+)\/v1\/(chat\/completions|messages)$/;

// Request headers passed on to a paid upstream (besides the key, which is set separately).
const FORWARD_REQUEST_HEADERS = ["accept", "anthropic-version", "anthropic-beta", "openai-organization", "openai-project", "openai-beta", "user-agent", "idempotency-key"];
// Request headers passed on to the local model: nothing that names an account.
const FORWARD_LOCAL_HEADERS = ["accept", "anthropic-version"];

// Response headers never passed back to the client.
const DROP_RESPONSE_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "set-cookie", "upgrade", "proxy-authenticate", "trailer", "te"]);

const OLLAMA_QUEUED = new Set(["/api/chat", "/api/generate", "/api/embed", "/api/embeddings", "/v1/chat/completions", "/v1/completions", "/v1/embeddings", "/v1/messages"]);
const OLLAMA_OPEN_POST = new Set(["/api/show"]);
const OLLAMA_OPEN_GET = new Set(["/api/tags", "/api/ps", "/api/version", "/v1/models"]);

// No keep-alive: a reused socket that died while idle would look like a request that reached
// the provider, and be charged. A fresh connection per request keeps that distinction clear.
const HTTP_AGENT = new HttpAgent({ keepAlive: false });
const HTTPS_AGENT = new HttpsAgent({ keepAlive: false });

export function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Constant-time check of a presented token against a stored SHA-256 hex hash. */
export function tokenMatches(token, hashHex) {
  if (typeof token !== "string" || !token) return false;
  const a = Buffer.from(sha256Hex(token), "hex");
  const b = Buffer.from(hashHex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The key or token a client sent: "Authorization: Bearer x" or "x-api-key: x". */
export function presentedKey(req) {
  const h = req.headers.authorization;
  if (typeof h === "string") {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(h);
    if (m) return m[1];
  }
  const k = req.headers["x-api-key"];
  return typeof k === "string" && k ? k.trim() : null;
}

/**
 * True when the caller is not this machine: a non-loopback address, or a request that came
 * through a reverse proxy (it adds a Forwarded or X-Forwarded-For header).
 */
/**
 * True when the Host header names this machine (localhost, 127.x.x.x or [::1], any port), or is
 * missing. A web page that uses DNS rebinding sends its own host name, so it is refused.
 */
export function hostIsLocal(hostHeader) {
  if (hostHeader === undefined) return true;
  const h = String(hostHeader).trim().toLowerCase();
  const name = h.startsWith("[") ? h.slice(0, h.indexOf("]") + 1) : h.replace(/:\d*$/, "");
  return name === "localhost" || name === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name);
}

export function isRemote(req) {
  if (req.headers.forwarded || req.headers["x-forwarded-for"] || req.headers["x-real-ip"]) return true;
  return !isLoopback(String(req.socket.remoteAddress ?? "").replace(/^::ffff:/, ""));
}

function errorBody(kind, status, type, message) {
  if (kind === "anthropic") return { type: "error", error: { type, message } };
  return { error: { message, type, code: type } };
}

function sendJson(res, status, obj, extra = {}) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...extra });
  res.end(text);
}

class HttpError extends Error {
  constructor(status, type, message, headers = {}) {
    super(message);
    this.status = status;
    this.type = type;
    this.headers = headers;
  }
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "request_too_large", `Request body is larger than ${limit} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Write with back-pressure; resolves false if the client went away. */
async function write(res, data) {
  if (res.destroyed || res.writableEnded) return false;
  if (res.write(data)) return true;
  const closed = once(res, "close").then(() => false);
  const drained = once(res, "drain").then(() => true);
  return Promise.race([closed, drained]);
}

/**
 * Send one HTTP request upstream with node:http(s).
 * Resolves to { status, ok, headers (Map), body (async iterable), cancel() }.
 * Rejects with an error whose `connected` says whether a connection to the upstream was made
 * (if not, the provider cannot have received the request).
 */
export function sendUpstream(target, { method = "POST", headers = {}, body = null, signal, timeoutMs = 600_000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(target);
    const https = url.protocol === "https:";
    const h = { ...headers };
    if (body !== null) h["content-length"] = Buffer.byteLength(body);
    let connected = false;
    const req = (https ? httpsRequest : httpRequest)(url, { method, headers: h, agent: https ? HTTPS_AGENT : HTTP_AGENT, signal });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error("upstream timed out"), { code: "UPSTREAM_TIMEOUT" })));
    req.on("socket", (sock) => {
      if (!sock.connecting) connected = true;
      else sock.once(https ? "secureConnect" : "connect", () => (connected = true));
    });
    req.on("error", (err) => {
      err.connected = connected;
      reject(err);
    });
    req.on("response", (res) => {
      const enc = String(res.headers["content-encoding"] ?? "identity").toLowerCase();
      let stream = res;
      if (enc === "gzip" || enc === "x-gzip") stream = res.pipe(createGunzip());
      else if (enc === "deflate") stream = res.pipe(createInflate());
      else if (enc === "br") stream = res.pipe(createBrotliDecompress());
      if (stream !== res) res.on("error", (e) => stream.destroy(e));
      resolve({
        status: res.statusCode,
        ok: res.statusCode >= 200 && res.statusCode < 300,
        headers: new Map(Object.entries(res.headers)),
        body: stream,
        cancel() {
          req.destroy();
        },
      });
    });
    req.end(body ?? undefined);
  });
}

function responseHeaders(up, extra) {
  const out = {};
  for (const [k, v] of up.headers) if (!DROP_RESPONSE_HEADERS.has(k)) out[k] = v;
  return { ...out, ...extra };
}

/**
 * Send an upstream response to the client while reading token usage from it.
 * Returns { usage, complete, model }. `complete` is true only when the provider's end
 * marker (or a full JSON body with usage) was seen.
 */
async function relay(up, res, kind, { hideUsageChunk = false, extraHeaders = {} } = {}) {
  const type = String(up.headers.get("content-type") ?? "");
  if (!res.headersSent && !res.destroyed) res.writeHead(up.status, responseHeaders(up, extraHeaders));
  try {
    if (type.includes("text/event-stream")) {
      const splitter = new SseSplitter();
      const tracker = new StreamTracker(kind === "ollama" ? "openai" : kind);
      const handle = (block) => {
        const usageOnly = tracker.onEvent(parseSseBlock(block));
        return usageOnly && hideUsageChunk ? "" : block;
      };
      for await (const chunk of up.body) {
        let out = "";
        for (const block of splitter.push(chunk)) out += handle(block);
        if (out && !(await write(res, out))) return { usage: tracker.usage, complete: false, model: tracker.model };
      }
      // A last event without the closing blank line still counts.
      const rest = splitter.flush();
      if (rest.trim()) {
        const out = handle(rest);
        if (out) await write(res, out);
      }
      res.end();
      return { usage: tracker.usage, complete: tracker.complete && !tracker.error, model: tracker.model };
    }
    if (type.includes("ndjson")) {
      const tracker = new NdjsonTracker();
      for await (const chunk of up.body) {
        tracker.push(chunk);
        if (!(await write(res, chunk))) return { usage: tracker.usage, complete: false, model: null };
      }
      tracker.flush();
      res.end();
      return { usage: tracker.usage, complete: tracker.complete, model: null };
    }
    const chunks = [];
    for await (const chunk of up.body) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    res.end(buf);
    let json = null;
    try {
      json = JSON.parse(buf.toString("utf8"));
    } catch {
      /* not JSON */
    }
    const usage = usageFromJson(kind, json);
    return { usage, complete: usage !== null, model: typeof json?.model === "string" ? json.model : null };
  } catch {
    // Upstream cut the stream, timed out, or we aborted because the client left.
    up.cancel?.();
    if (!res.destroyed) res.destroy();
    return { usage: null, complete: false, model: null };
  }
}

/** Throw away an upstream response we decided not to use. */
function discard(up) {
  try {
    up?.cancel();
  } catch {
    /* ignore */
  }
}

function newRid() {
  return randomBytes(8).toString("hex");
}

/** Cap Ollama generation settings that a member could use to hold the machine. */
export function limitOllamaBody(path, body, share) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  delete body.keep_alive; // members must not pin or unload models for everyone
  const cap = (v, max) => (Number.isInteger(v) && v > 0 && v <= max ? v : max);
  if (path.startsWith("/api/")) {
    if (path === "/api/chat" || path === "/api/generate") {
      const o = body.options && typeof body.options === "object" && !Array.isArray(body.options) ? body.options : {};
      o.num_predict = cap(o.num_predict, share.maxPredict); // -1 / -2 (no limit) become the cap
      if (o.num_ctx !== undefined) o.num_ctx = cap(o.num_ctx, share.maxCtx);
      body.options = o;
    } else if (body.options && typeof body.options === "object" && body.options.num_ctx !== undefined) {
      body.options.num_ctx = cap(body.options.num_ctx, share.maxCtx);
    }
  } else if (path === "/v1/chat/completions" || path === "/v1/completions" || path === "/v1/messages") {
    if (path === "/v1/messages") body.max_tokens = cap(body.max_tokens, share.maxPredict);
    else {
      body.max_tokens = cap(body.max_completion_tokens ?? body.max_tokens, share.maxPredict);
      delete body.max_completion_tokens;
    }
  }
  return body;
}

export function createGuard(cfg, { env = process.env, log = (line) => console.log(line), now = () => new Date(), reports = true } = {}) {
  const ledger = new Ledger(cfg.dataDir);
  const budget = new Budget(cfg.projects);
  const share = cfg.ollamaShare;
  const ollamaQueue = new FairQueue({
    maxConcurrent: share?.maxConcurrent ?? 1,
    maxQueue: share?.maxQueue ?? 64,
    memberMaxRunning: share?.memberMaxRunning,
    memberMaxWaiting: share?.memberMaxWaiting ?? 8,
  });
  const inflight = new Map(); // handler promise -> { ac, started }
  const openRids = new Set();
  let reportTimer = null;
  let closing = false;

  // Count what was already spent (ledger replay). Unsettled reservations count in full.
  // Caps are per day and per month, so this month and the last one are enough.
  const startNow = now();
  for (const r of effectiveRecords(ledger.read({ since: new Date(Date.UTC(startNow.getUTCFullYear(), startNow.getUTCMonth() - 1, 1)) }))) {
    if (r.type === "request" && r.project && Object.hasOwn(cfg.projects, r.project) && r.costNano > 0) budget.record(r.project, r.costNano, new Date(r.ts));
  }

  function logLine(rec) {
    const who = rec.project ?? `member:${rec.member}`;
    const parts = [rec.ts, who, rec.route ?? "-", safeText(rec.model ?? "-", 100), rec.status ?? "-", formatUsd(rec.costNano ?? 0)];
    log(`${parts.join(" ")}${rec.estimated ? " (estimated)" : ""}${rec.reason ? ` [${safeText(rec.reason, 100)}]` : ""}`);
  }

  function record(rec) {
    ledger.append(rec);
    if (rec.type !== "reserve") logLine(rec);
  }

  function upstreamHeaders(kind, req, key, { bearer = false, local = false } = {}) {
    const h = { "content-type": "application/json", "accept-encoding": "identity" };
    for (const name of local ? FORWARD_LOCAL_HEADERS : FORWARD_REQUEST_HEADERS) {
      const v = req.headers[name];
      if (typeof v === "string") h[name] = v;
    }
    if (key) {
      if (kind === "openai" || bearer) h.authorization = `Bearer ${key}`;
      else h["x-api-key"] = key;
    }
    return h;
  }

  function reject(base, started, reason, message) {
    record({ ...base, type: "rejected", status: 400, reason, ms: Date.now() - started });
    throw new HttpError(400, "invalid_request_error", message);
  }

  async function handleChat(req, res, projectName, kind, ac) {
    const started = Date.now();
    const ts = now().toISOString();
    if (!Object.hasOwn(cfg.projects, projectName)) throw new HttpError(404, "not_found", "Unknown project");
    const project = cfg.projects[projectName];
    if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "Use POST");

    // 1. Who is calling, and with which key upstream.
    const presented = presentedKey(req);
    let upstreamKey;
    let keyAsBearer = false;
    if (project.auth.mode === "token") {
      if (!tokenMatches(presented, project.auth.tokenSha256)) throw new HttpError(401, "authentication_error", "Invalid project token");
      const envName = cfg.upstreams[kind]?.apiKeyEnv;
      upstreamKey = envName ? env[envName] : undefined;
    } else {
      if (isRemote(req)) throw new HttpError(403, "permission_error", "This project has no token, so it only accepts requests from this machine (not through a reverse proxy)");
      if (!presented) throw new HttpError(401, "authentication_error", "Send your provider API key (passthrough project)");
      upstreamKey = presented;
      keyAsBearer = typeof req.headers.authorization === "string" && !req.headers["x-api-key"];
    }

    // 2. Read the request.
    const raw = await readBody(req, cfg.defaults.maxBodyBytes);
    let body;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new HttpError(400, "invalid_request_error", "Body is not valid JSON");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "invalid_request_error", "Body must be a JSON object");
    if (typeof body.model !== "string" || !body.model) throw new HttpError(400, "invalid_request_error", "model is required");
    const model = body.model;
    const streaming = body.stream === true;
    const clientAskedUsage = kind === "openai" && body.stream_options?.include_usage === true;
    const base = { ts, type: "request", project: projectName, provider: kind, model };
    const limitProblem = outputLimitProblem(kind, body);
    if (limitProblem) reject(base, started, "invalid output limit", limitProblem);

    // 3. Try the local model for easy requests.
    let fallbackReason = null;
    const optOut = String(req.headers["x-cost-guard-route"] ?? "").toLowerCase() === "upstream";
    const decision = optOut ? { easy: false } : classify(kind, body, project.routing);
    if (decision.easy) {
      const localBody = { ...body, model: project.routing.localModel };
      if (kind === "openai" && streaming) localBody.stream_options = { ...(body.stream_options ?? {}), include_usage: true };
      let release = null;
      let up = null;
      try {
        release = await ollamaQueue.acquire(`project:${projectName}`, ac.signal);
        const target = cfg.upstreams.ollama.baseUrl + (kind === "openai" ? "/v1/chat/completions" : "/v1/messages");
        up = await sendUpstream(target, { headers: upstreamHeaders(kind, req, null, { local: true }), body: JSON.stringify(localBody), signal: ac.signal, timeoutMs: cfg.defaults.upstreamTimeoutMs });
      } catch (err) {
        if (ac.signal.aborted) {
          release?.();
          return;
        }
        fallbackReason = err instanceof QueueFullError ? "local queue full" : "local model unreachable";
      }
      if (up && up.ok) {
        try {
          const { usage, complete } = await relay(up, res, kind, { hideUsageChunk: !clientAskedUsage, extraHeaders: { "x-cost-guard-route": "local" } });
          const price = findPrice(cfg.prices, model);
          const savedNano = usage && price ? usageCost(price, usage) : 0;
          record({ ...base, servedModel: project.routing.localModel, route: "local", status: up.status, ...(usage ?? {}), costNano: 0, savedNano, estimated: !complete, ms: Date.now() - started });
        } finally {
          release?.();
        }
        return;
      }
      if (up) {
        fallbackReason = `local model answered ${up.status}`;
        discard(up);
      }
      release?.();
      if (!project.routing.fallback) throw new HttpError(502, "api_error", `Local model failed (${fallbackReason}) and fallback is off`);
    }

    // 4. Paid route: checks, price, worst case, reservation.
    const upstream = cfg.upstreams[kind];
    if (!upstream) throw new HttpError(502, "api_error", `No ${kind} upstream is configured`);
    if (!upstreamKey) throw new HttpError(500, "api_error", `The proxy has no ${kind} key (environment variable ${upstream.apiKeyEnv ?? "not configured"})`);
    const price = findPrice(cfg.prices, model);
    if (!price) reject(base, started, "no price for model", `No price is configured for model "${safeText(model, 100)}", so its cost cannot be capped`);
    const unpriceable = unpriceableField(kind, body);
    if (unpriceable) reject(base, started, "unpriceable field", `Refused: ${unpriceable}`);
    const external = externalInputs(kind, body);
    if (external.length && cfg.defaults.externalInputTokens === null) {
      reject(base, started, "external input", `Refused: this request makes the provider add content of a size the proxy cannot see (${external.slice(0, 3).join(", ")}). Set defaults.externalInputTokens to allow it with a fixed allowance.`);
    }
    const maxOut = ensureMaxOutput(kind, body, cfg.defaults.maxOutputTokens, upstream.outputLimitField);
    if (kind === "openai" && streaming) body.stream_options = { ...(body.stream_options ?? {}), include_usage: true };
    const inputBound = inputTokensUpperBound(body, {
      mediaTokens: price.mediaTokens ?? cfg.defaults.mediaTokens,
      pdfPageTextTokens: cfg.defaults.pdfPageTextTokens,
      externalTokens: cfg.defaults.externalInputTokens ?? 0,
      kind,
    });
    const worst = worstCaseCost(price, inputBound, maxOut * choiceCount(kind, body), { cacheWrites: kind === "anthropic" });
    const route = fallbackReason ? "fallback" : "upstream";
    const r = budget.reserve(projectName, worst, now());
    if (!r.ok) {
      record({ ...base, type: "blocked", status: 429, reason: r.reason, costNano: 0, ms: Date.now() - started });
      sendJson(
        res,
        429,
        errorBody(kind, 429, kind === "anthropic" ? "rate_limit_error" : "insufficient_quota", `Spending cap reached for project "${projectName}" (${r.reason}). This request could cost up to ${formatUsd(worst)}; ${formatUsd(r.remaining)} is left.`),
        { "x-should-retry": "false", "x-cost-guard-blocked": r.reason },
      );
      return;
    }
    // Written before the request goes out: if the proxy dies now, this still counts.
    const rid = newRid();
    openRids.add(rid);
    record({ ...base, type: "reserve", rid, route, costNano: worst });

    // 5. Forward and settle.
    let charged = worst;
    let estimated = true;
    let status = 502;
    let usage = null;
    let answeredModel = null;
    try {
      const target = upstream.baseUrl + (kind === "openai" ? "/chat/completions" : "/v1/messages");
      let up;
      try {
        up = await sendUpstream(target, { headers: upstreamHeaders(kind, req, upstreamKey, { bearer: keyAsBearer }), body: JSON.stringify(body), signal: ac.signal, timeoutMs: cfg.defaults.upstreamTimeoutMs });
      } catch (err) {
        if (ac.signal.aborted) {
          // Client left (or the proxy is stopping) before any answer. It may be running upstream.
          status = 499;
          return;
        }
        if (!err.connected) {
          // No connection was ever made: the provider cannot have seen the request.
          charged = 0;
          estimated = false;
          throw new HttpError(502, "api_error", `Could not reach the ${kind} upstream`, { "x-should-retry": "false" });
        }
        // Connected, then reset or timed out: the provider may have run (and billed) it.
        throw new HttpError(502, "api_error", `The ${kind} upstream did not answer (${err.code === "UPSTREAM_TIMEOUT" ? "timed out" : "connection lost"}); counted at its worst-case cost`, { "x-should-retry": "false" });
      }
      status = up.status;
      const extraHeaders = { "x-cost-guard-route": route };
      if (!up.ok) {
        // Failed requests are not billed by the providers.
        await relay(up, res, kind, { extraHeaders });
        charged = 0;
        estimated = false;
        return;
      }
      const out = await relay(up, res, kind, { hideUsageChunk: !clientAskedUsage, extraHeaders });
      usage = out.usage;
      answeredModel = out.model && out.model !== model ? out.model : null;
      // If the provider says another model answered and that model has a price, use the higher cost.
      const answeredPrice = answeredModel ? findPrice(cfg.prices, answeredModel) : null;
      const cost = (u) => Math.max(usageCost(price, u), answeredPrice ? usageCost(answeredPrice, u) : 0);
      if (out.complete && usage) {
        charged = cost(usage);
        estimated = false;
      } else if (usage) {
        charged = Math.max(worst, cost(usage));
      }
    } finally {
      budget.settle(r.id, charged);
      openRids.delete(rid);
      record({ ...base, rid, route, status, answeredModel, ...(usage ?? {}), costNano: charged, estimated, reason: fallbackReason ?? undefined, ms: Date.now() - started });
    }
  }

  async function handleOllama(req, res, subPath, ac) {
    const started = Date.now();
    if (!share) throw new HttpError(404, "not_found", "Ollama sharing is off");
    const presented = presentedKey(req);
    const member = Object.entries(share.members).find(([, a]) => tokenMatches(presented, a.tokenSha256))?.[0];
    if (!member) throw new HttpError(401, "authentication_error", "Invalid member token");

    const isGet = req.method === "GET" || req.method === "HEAD";
    const allowed = isGet
      ? OLLAMA_OPEN_GET.has(subPath) || subPath.startsWith("/v1/models/")
      : req.method === "POST" && (OLLAMA_QUEUED.has(subPath) || OLLAMA_OPEN_POST.has(subPath));
    if (!allowed) throw new HttpError(403, "permission_error", "This Ollama endpoint is not shared");
    if (subPath.includes("..") || subPath.includes("%")) throw new HttpError(400, "invalid_request_error", "Bad path");

    const target = cfg.upstreams.ollama.baseUrl + subPath;
    const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(share.requestTimeoutMs)]);
    if (isGet) {
      let up;
      try {
        up = await sendUpstream(target, { method: req.method, headers: { accept: "application/json", "accept-encoding": "identity" }, signal, timeoutMs: cfg.defaults.upstreamTimeoutMs });
      } catch {
        if (ac.signal.aborted) return;
        throw new HttpError(502, "api_error", "Could not reach Ollama");
      }
      await relay(up, res, "ollama");
      return;
    }

    const raw = await readBody(req, cfg.defaults.maxBodyBytes);
    let body;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new HttpError(400, "invalid_request_error", "Body is not valid JSON");
    }
    const model = typeof body?.model === "string" ? body.model : undefined;
    limitOllamaBody(subPath, body, share);
    const queued = OLLAMA_QUEUED.has(subPath);
    let release = null;
    if (queued) {
      try {
        release = await ollamaQueue.acquire(`member:${member}`, signal);
      } catch (err) {
        if (err instanceof QueueFullError) {
          record({ ts: now().toISOString(), type: "blocked", member, provider: "ollama", model, route: "share", status: 503, reason: "queue full" });
          throw new HttpError(503, "overloaded_error", `${err.message}. Try again soon.`);
        }
        if (ac.signal.aborted) return; // client left while waiting
        throw new HttpError(504, "timeout_error", "Waited too long for the shared Ollama machine");
      }
    }
    try {
      let up;
      try {
        up = await sendUpstream(target, { headers: { "content-type": "application/json", "accept-encoding": "identity" }, body: JSON.stringify(body), signal, timeoutMs: cfg.defaults.upstreamTimeoutMs });
      } catch {
        if (ac.signal.aborted) return;
        throw new HttpError(502, "api_error", signal.aborted ? "The request ran longer than the shared Ollama time limit" : "Could not reach Ollama");
      }
      const { usage, complete } = await relay(up, res, "ollama");
      if (queued) record({ ts: now().toISOString(), type: "request", member, provider: "ollama", model, route: "share", status: up.status, ...(usage ?? {}), costNano: 0, estimated: !complete, ms: Date.now() - started });
    } finally {
      release?.();
    }
  }

  function status() {
    const out = { projects: {}, ollama: { running: ollamaQueue.running, waiting: ollamaQueue.waiting } };
    for (const name of Object.keys(cfg.projects)) {
      const s = budget.state(name, now());
      out.projects[name] = {
        monthSpentUsd: nanoToUsd(s.monthSpent),
        monthCapUsd: nanoToUsd(s.monthCap),
        daySpentUsd: nanoToUsd(s.daySpent),
        dayCapUsd: s.dayCap === null ? null : nanoToUsd(s.dayCap),
        reservedUsd: nanoToUsd(s.monthReserved),
        remainingUsd: nanoToUsd(budget.remaining(name, now())),
      };
    }
    return out;
  }

  async function handle(req, res, ac) {
    res.on("close", () => {
      if (!res.writableFinished) ac.abort();
    });
    let path;
    try {
      path = new URL(req.url, "http://localhost").pathname;
    } catch {
      path = "/";
    }
    const m = CHAT_PATH_RE.exec(path);
    const kind = m ? (m[2] === "messages" ? "anthropic" : "openai") : "openai";
    try {
      if (closing) throw new HttpError(503, "overloaded_error", "The proxy is stopping");
      // On a loopback address, only names of this machine are accepted (no DNS rebinding).
      if (isLoopback(cfg.listen.host) && !hostIsLocal(req.headers.host)) throw new HttpError(403, "permission_error", "Host header is not a name of this machine");
      if (path === "/healthz" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok\n");
        return;
      }
      if (path === "/status" && req.method === "GET") {
        if (isRemote(req)) throw new HttpError(403, "permission_error", "Status is only shown on this machine");
        sendJson(res, 200, status());
        return;
      }
      // `inflight` does not yet include this request (it is added after handle() starts).
      if (inflight.size >= cfg.defaults.maxConcurrentRequests) throw new HttpError(503, "overloaded_error", "Too many requests at once");
      if (m) return await handleChat(req, res, m[1], kind, ac);
      if (path.startsWith("/ollama/")) return await handleOllama(req, res, path.slice("/ollama".length), ac);
      throw new HttpError(404, "not_found", "Unknown path. Use /p/<project>/v1/chat/completions or /p/<project>/v1/messages");
    } catch (err) {
      if (err instanceof HttpError) sendJson(res, err.status, errorBody(kind, err.status, err.type, err.message), err.headers);
      else {
        log(`${now().toISOString()} internal error: ${safeText(err?.name ?? "Error", 40)}`);
        sendJson(res, 500, errorBody(kind, 500, "api_error", "Internal proxy error"));
      }
    }
  }

  const server = createServer((req, res) => {
    const ac = new AbortController();
    const p = handle(req, res, ac).finally(() => inflight.delete(p));
    inflight.set(p, { ac, started: Date.now() });
  });
  server.headersTimeout = 60_000;
  // Time limit for receiving each client request (body included). Answers may stream longer.
  server.requestTimeout = cfg.defaults.requestTimeoutMs;

  function writeReports() {
    // Do not write a week while a request that started in it is still running.
    let oldest = Infinity;
    for (const { started } of inflight.values()) oldest = Math.min(oldest, started);
    for (const file of writeMissingReports(cfg, ledger, now(), { openRids, notBefore: oldest })) log(`${now().toISOString()} wrote ${file}`);
  }

  return {
    server,
    budget,
    ledger,
    ollamaQueue,
    status,
    get inflight() {
      return inflight.size;
    },
    async listen() {
      ledger.lock();
      try {
        server.listen(cfg.listen.port, cfg.listen.host);
        await once(server, "listening");
      } catch (err) {
        ledger.unlock();
        throw err;
      }
      if (reports) {
        const tick = () => {
          try {
            writeReports();
          } catch (err) {
            log(`${now().toISOString()} report failed: ${safeText(err.message)}`);
          }
        };
        tick();
        reportTimer = setInterval(tick, 60 * 60 * 1000);
        reportTimer.unref();
      }
      return server.address();
    },
    /**
     * Stop: refuse new requests, let running ones finish for up to `defaults.shutdownGraceMs`,
     * then abort the rest (they are charged at their worst case) and write every record.
     */
    async close({ graceMs = cfg.defaults.shutdownGraceMs } = {}) {
      closing = true;
      if (reportTimer) clearInterval(reportTimer);
      const closed = new Promise((resolve) => server.close(() => resolve()));
      server.closeIdleConnections?.();
      const pending = [...inflight.keys()];
      if (pending.length) {
        let timer;
        const timeout = new Promise((r) => (timer = setTimeout(r, graceMs)));
        await Promise.race([Promise.allSettled(pending), timeout]);
        clearTimeout(timer);
        for (const { ac } of inflight.values()) ac.abort();
        await Promise.allSettled([...inflight.keys()]);
      }
      server.closeAllConnections?.();
      await closed;
      ledger.unlock();
    },
  };
}
