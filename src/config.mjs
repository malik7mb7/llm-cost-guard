// Load and check the config file. Errors name the field, never a secret value.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export class ConfigError extends Error {}

export function isLoopback(host) {
  return LOOPBACK.has(host) || /^127\.\d+\.\d+\.\d+$/.test(host);
}

function fail(msg) {
  throw new ConfigError(msg);
}

function num(v, field, { min = 0, integer = false, optional = false } = {}) {
  if (v === undefined || v === null) {
    if (optional) return undefined;
    fail(`${field} is required`);
  }
  if (typeof v !== "number" || !Number.isFinite(v) || v < min) fail(`${field} must be a number >= ${min}`);
  if (integer && !Number.isInteger(v)) fail(`${field} must be a whole number`);
  return v;
}

function url(v, field) {
  if (typeof v !== "string") fail(`${field} is required`);
  let u;
  try {
    u = new URL(v);
  } catch {
    fail(`${field} is not a valid URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") fail(`${field} must start with http:// or https://`);
  if (u.username || u.password) fail(`${field} must not contain a user name or password`);
  return v.replace(/\/+$/, "");
}

function auth(v, field) {
  if (v === undefined || v === "passthrough") return { mode: "passthrough" };
  if (v && typeof v === "object" && typeof v.tokenSha256 === "string") {
    const h = v.tokenSha256.toLowerCase();
    if (!SHA256_RE.test(h)) fail(`${field}.tokenSha256 must be 64 hex characters (use: llm-cost-guard new-token)`);
    return { mode: "token", tokenSha256: h };
  }
  fail(`${field} must be "passthrough" or { "tokenSha256": "..." }`);
}

/** Validate a parsed config object. `baseDir` resolves relative paths. Returns a normalized copy. */
export function validateConfig(raw, baseDir = process.cwd()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("config must be a JSON object");

  const listen = raw.listen ?? {};
  const host = listen.host ?? "127.0.0.1";
  if (typeof host !== "string" || !host) fail("listen.host must be a string");
  const port = num(listen.port ?? 8787, "listen.port", { integer: true });
  if (port > 65535) fail("listen.port must be <= 65535");

  const dataDir = resolve(baseDir, raw.dataDir ?? "./llm-cost-guard-data");
  const reportDir = resolve(baseDir, raw.reportDir ?? `${dataDir}/reports`);

  const ups = raw.upstreams ?? {};
  const upstreams = {};
  for (const name of ["openai", "anthropic", "ollama"]) {
    const u = ups[name];
    if (u === undefined) continue;
    if (!u || typeof u !== "object") fail(`upstreams.${name} must be an object`);
    upstreams[name] = { baseUrl: url(u.baseUrl, `upstreams.${name}.baseUrl`) };
    if (u.apiKeyEnv !== undefined) {
      if (name === "ollama") fail("upstreams.ollama.apiKeyEnv is not supported (a local Ollama needs no key)");
      if (typeof u.apiKeyEnv !== "string" || !ENV_NAME_RE.test(u.apiKeyEnv)) fail(`upstreams.${name}.apiKeyEnv must be an environment variable name`);
      upstreams[name].apiKeyEnv = u.apiKeyEnv;
    }
  }
  for (const name of Object.keys(ups)) if (!["openai", "anthropic", "ollama"].includes(name)) fail(`upstreams.${name}: unknown upstream (use openai, anthropic or ollama)`);

  const prices = {};
  for (const [model, p] of Object.entries(raw.prices ?? {})) {
    if (!p || typeof p !== "object") fail(`prices.${model} must be an object`);
    prices[model] = {
      input: num(p.input, `prices.${model}.input`),
      output: num(p.output, `prices.${model}.output`),
    };
    const ci = num(p.cachedInput, `prices.${model}.cachedInput`, { optional: true });
    const cw = num(p.cacheWrite, `prices.${model}.cacheWrite`, { optional: true });
    const cw1 = num(p.cacheWrite1h, `prices.${model}.cacheWrite1h`, { optional: true });
    if (ci !== undefined) prices[model].cachedInput = ci;
    if (cw !== undefined) prices[model].cacheWrite = cw;
    if (cw1 !== undefined) prices[model].cacheWrite1h = cw1;
  }

  const d = raw.defaults ?? {};
  const defaults = {
    maxOutputTokens: num(d.maxOutputTokens ?? 4096, "defaults.maxOutputTokens", { integer: true, min: 1 }),
    mediaTokens: num(d.mediaTokens ?? 3000, "defaults.mediaTokens", { integer: true }),
    // null: refuse requests that pull in content of unknown size (see externalInputs).
    externalInputTokens: d.externalInputTokens === undefined || d.externalInputTokens === null ? null : num(d.externalInputTokens, "defaults.externalInputTokens", { integer: true }),
    maxBodyBytes: num(d.maxBodyBytes ?? 20 * 1024 * 1024, "defaults.maxBodyBytes", { integer: true, min: 1024 }),
    upstreamTimeoutMs: num(d.upstreamTimeoutMs ?? 10 * 60 * 1000, "defaults.upstreamTimeoutMs", { integer: true, min: 1000 }),
    requestTimeoutMs: num(d.requestTimeoutMs ?? 2 * 60 * 1000, "defaults.requestTimeoutMs", { integer: true, min: 1000 }),
    maxConcurrentRequests: num(d.maxConcurrentRequests ?? 256, "defaults.maxConcurrentRequests", { integer: true, min: 1 }),
    shutdownGraceMs: num(d.shutdownGraceMs ?? 30 * 1000, "defaults.shutdownGraceMs", { integer: true }),
  };

  if (!raw.projects || typeof raw.projects !== "object" || !Object.keys(raw.projects).length) fail("projects: add at least one project");
  const projects = {};
  for (const [name, p] of Object.entries(raw.projects)) {
    if (!PROJECT_NAME_RE.test(name)) fail(`projects.${name}: names use a-z, 0-9, "-" and "_" (max 64)`);
    if (!p || typeof p !== "object") fail(`projects.${name} must be an object`);
    const proj = {
      monthlyUsd: num(p.monthlyUsd, `projects.${name}.monthlyUsd`),
      dailyUsd: num(p.dailyUsd, `projects.${name}.dailyUsd`, { optional: true }),
      auth: auth(p.auth, `projects.${name}.auth`),
      routing: null,
    };
    if (p.routing !== undefined && p.routing !== null) {
      const r = p.routing;
      if (typeof r !== "object") fail(`projects.${name}.routing must be an object`);
      if (typeof r.localModel !== "string" || !r.localModel) fail(`projects.${name}.routing.localModel is required`);
      if (!upstreams.ollama) fail(`projects.${name}.routing needs upstreams.ollama`);
      if (r.models !== undefined && (!Array.isArray(r.models) || r.models.some((m) => typeof m !== "string"))) {
        fail(`projects.${name}.routing.models must be a list of model names`);
      }
      proj.routing = {
        localModel: r.localModel,
        models: r.models ?? [],
        maxInputTokens: num(r.maxInputTokens ?? 1000, `projects.${name}.routing.maxInputTokens`, { integer: true }),
        maxOutputTokens: num(r.maxOutputTokens ?? 1024, `projects.${name}.routing.maxOutputTokens`, { integer: true }),
        fallback: r.fallback !== false,
      };
    }
    projects[name] = proj;
  }

  let ollamaShare = null;
  if (raw.ollamaShare !== undefined && raw.ollamaShare !== null) {
    const s = raw.ollamaShare;
    if (!upstreams.ollama) fail("ollamaShare needs upstreams.ollama");
    if (!s.members || typeof s.members !== "object" || !Object.keys(s.members).length) fail("ollamaShare.members: add at least one member");
    const members = {};
    for (const [m, v] of Object.entries(s.members)) {
      if (!PROJECT_NAME_RE.test(m)) fail(`ollamaShare.members.${m}: names use a-z, 0-9, "-" and "_"`);
      const a = auth(v?.auth ?? (v?.tokenSha256 ? { tokenSha256: v.tokenSha256 } : undefined), `ollamaShare.members.${m}`);
      if (a.mode !== "token") fail(`ollamaShare.members.${m} needs a tokenSha256`);
      members[m] = a;
    }
    const maxConcurrent = num(s.maxConcurrent ?? 1, "ollamaShare.maxConcurrent", { integer: true, min: 1 });
    const maxQueue = num(s.maxQueue ?? 64, "ollamaShare.maxQueue", { integer: true });
    ollamaShare = {
      members,
      maxConcurrent,
      maxQueue,
      memberMaxRunning: num(s.memberMaxRunning ?? maxConcurrent, "ollamaShare.memberMaxRunning", { integer: true, min: 1 }),
      memberMaxWaiting: num(s.memberMaxWaiting ?? Math.min(8, Math.max(1, Math.floor(maxQueue / 2))), "ollamaShare.memberMaxWaiting", { integer: true }),
      requestTimeoutMs: num(s.requestTimeoutMs ?? 10 * 60 * 1000, "ollamaShare.requestTimeoutMs", { integer: true, min: 1000 }),
      maxPredict: num(s.maxPredict ?? 4096, "ollamaShare.maxPredict", { integer: true, min: 1 }),
      maxCtx: num(s.maxCtx ?? 32768, "ollamaShare.maxCtx", { integer: true, min: 256 }),
    };
  }

  // Binding beyond this machine is only allowed when nobody can get in without a token.
  if (!isLoopback(host)) {
    const open = Object.entries(projects).filter(([, p]) => p.auth.mode !== "token").map(([n]) => n);
    if (open.length) fail(`listen.host is ${host}, which other machines can reach. Projects without a token: ${open.join(", ")}. Give every project auth.tokenSha256, or listen on 127.0.0.1.`);
  }

  return { listen: { host, port }, dataDir, reportDir, upstreams, prices, defaults, projects, ollamaShare };
}

/**
 * Things that are valid but will fail at request time: a token project whose upstream
 * key variable is missing. Returns warning strings (variable names only, never values).
 */
export function configWarnings(cfg, env = process.env) {
  const out = [];
  const tokenProjects = Object.entries(cfg.projects).filter(([, p]) => p.auth.mode === "token");
  for (const kind of ["openai", "anthropic"]) {
    const u = cfg.upstreams[kind];
    if (!u) {
      out.push(`upstreams.${kind} is not set: /v1/${kind === "openai" ? "chat/completions" : "messages"} requests will get 502`);
      continue;
    }
    if (tokenProjects.length && !u.apiKeyEnv) out.push(`upstreams.${kind}.apiKeyEnv is not set: token projects (${tokenProjects.map(([n]) => n).join(", ")}) cannot call ${kind}`);
    // Passthrough projects bring their own key, so the variable only matters for token projects.
    if (tokenProjects.length && u.apiKeyEnv && !env[u.apiKeyEnv]) out.push(`environment variable ${u.apiKeyEnv} is not set (needed by token projects)`);
  }
  if (!Object.keys(cfg.prices).length) out.push("prices is empty: every paid request will be rejected");
  return out;
}

export function loadConfig(path) {
  const text = readFileSync(path, "utf8");
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message can quote part of the file; keep it out of the output.
    throw new ConfigError(`${path} is not valid JSON`);
  }
  return validateConfig(raw, dirname(resolve(path)));
}
