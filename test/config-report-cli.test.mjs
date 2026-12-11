import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configWarnings, isLoopback, validateConfig } from "../src/config.mjs";
import { Ledger } from "../src/ledger.mjs";
import { usdToNano } from "../src/money.mjs";
import { buildReport, isoWeek, parseWeek, renderJson, renderMarkdown, weekStart, writeMissingReports } from "../src/report.mjs";
import { sha256Hex } from "../src/server.mjs";
import { removeDir, tempDir } from "./helpers.mjs";

const BIN = fileURLToPath(new URL("../bin/llm-cost-guard.mjs", import.meta.url));
const HASH = "a".repeat(64);
const base = () => ({ upstreams: { openai: { baseUrl: "http://127.0.0.1:1/v1" } }, prices: { m: { input: 1, output: 2 } }, projects: { web: { monthlyUsd: 5 } } });

// ---------- config ----------

test("config: defaults", () => {
  const c = validateConfig(base(), "/tmp/x");
  assert.equal(c.listen.host, "127.0.0.1");
  assert.equal(c.listen.port, 8787);
  assert.equal(c.projects.web.auth.mode, "passthrough");
  assert.equal(c.defaults.maxOutputTokens, 4096);
  assert.equal(c.projects.web.routing, null);
});

test("config: refuses to listen beyond this machine while a project has no token", () => {
  const raw = { ...base(), listen: { host: "0.0.0.0" } };
  assert.throws(() => validateConfig(raw), /other machines can reach.*web/);
  raw.projects.web.auth = { tokenSha256: HASH };
  assert.equal(validateConfig(raw).listen.host, "0.0.0.0");
});

test("config: isLoopback", () => {
  for (const h of ["127.0.0.1", "127.5.0.1", "::1", "localhost"]) assert.equal(isLoopback(h), true, h);
  for (const h of ["0.0.0.0", "192.168.1.5", "::", "example.com"]) assert.equal(isLoopback(h), false, h);
});

test("config: clear errors for bad values", () => {
  const cases = [
    [(c) => (c.projects = {}), /at least one project/],
    [(c) => (c.projects = { "Bad Name": { monthlyUsd: 1 } }), /names use/],
    [(c) => (c.projects.web.monthlyUsd = -1), /monthlyUsd must be a number/],
    [(c) => (c.projects.web.auth = { tokenSha256: "abc" }), /64 hex/],
    [(c) => (c.upstreams.openai.baseUrl = "ftp://x"), /http/],
    [(c) => (c.upstreams.openai.baseUrl = "https://user:pw@example.com"), /user name or password/],
    [(c) => (c.upstreams.openai.apiKeyEnv = "not a name"), /environment variable name/],
    [(c) => (c.upstreams.other = { baseUrl: "http://x" }), /unknown upstream/],
    [(c) => (c.projects.web.routing = { localModel: "x" }), /needs upstreams.ollama/],
    [(c) => (c.ollamaShare = { members: { a: {} } }), /needs upstreams.ollama/],
    [(c) => (c.prices.m.output = "2"), /prices.m.output/],
    [(c) => (c.listen = { port: 70000 }), /65535/],
  ];
  for (const [change, re] of cases) {
    const c = base();
    change(c);
    assert.throws(() => validateConfig(c), re);
  }
});

test("config: Ollama members always need a token", () => {
  const c = { ...base(), upstreams: { ollama: { baseUrl: "http://127.0.0.1:11434" } }, ollamaShare: { members: { sara: {} } } };
  assert.throws(() => validateConfig(c), /needs a tokenSha256/);
  c.ollamaShare.members.sara = { tokenSha256: HASH };
  assert.equal(validateConfig(c).ollamaShare.maxConcurrent, 1);
});

test("config: warnings name variables, never values", () => {
  const raw = base();
  raw.upstreams.openai.apiKeyEnv = "MY_KEY_VAR";
  raw.projects.web.auth = { tokenSha256: HASH };
  const w = configWarnings(validateConfig(raw), {});
  assert.ok(w.some((x) => x.includes("MY_KEY_VAR is not set")));
  delete raw.projects.web.auth;
  assert.ok(!configWarnings(validateConfig(raw), {}).some((x) => x.includes("MY_KEY_VAR")), "passthrough projects do not need the variable");
  raw.projects.web.auth = { tokenSha256: HASH };
  assert.ok(w.some((x) => x.includes("upstreams.anthropic is not set")));
  const none = configWarnings(validateConfig(raw), { MY_KEY_VAR: "sk-test-FAKE-value" });
  assert.ok(!none.join(" ").includes("sk-test-FAKE-value"));
});

// ---------- report ----------

test("isoWeek and weekStart agree, including year edges", () => {
  assert.deepEqual(isoWeek(new Date("2026-12-11T12:00:00Z")), { year: 2026, week: 50 });
  assert.deepEqual(isoWeek(new Date("2027-01-01T00:00:00Z")), { year: 2026, week: 53 });
  assert.deepEqual(isoWeek(new Date("2024-12-30T00:00:00Z")), { year: 2025, week: 1 });
  assert.equal(weekStart(2026, 50).toISOString(), "2026-12-07T00:00:00.000Z");
  assert.equal(weekStart(2025, 1).toISOString(), "2024-12-30T00:00:00.000Z");
});

test("parseWeek", () => {
  const now = new Date("2026-12-11T12:00:00Z");
  assert.deepEqual(parseWeek("last", now), { year: 2026, week: 49 });
  assert.deepEqual(parseWeek(undefined, now), { year: 2026, week: 49 });
  assert.deepEqual(parseWeek("this", now), { year: 2026, week: 50 });
  assert.deepEqual(parseWeek("2026-W05"), { year: 2026, week: 5 });
  assert.throws(() => parseWeek("2026-W54"), /not a week/);
  assert.throws(() => parseWeek("2025-W53"), /not a week/);
  assert.throws(() => parseWeek("week 5"), /must look like/);
});

const reportCfg = () => validateConfig({ ...base(), projects: { web: { monthlyUsd: 5 }, api: { monthlyUsd: 1 } } });

const RECORDS = [
  { ts: "2026-12-01T10:00:00.000Z", type: "request", project: "web", provider: "openai", model: "m", route: "upstream", input: 1, output: 1, costNano: usdToNano(1) },
  { ts: "2026-12-08T10:00:00.000Z", type: "request", project: "web", provider: "openai", model: "m", route: "upstream", input: 100, output: 50, costNano: usdToNano(0.5) },
  { ts: "2026-12-08T11:00:00.000Z", type: "request", project: "web", provider: "openai", model: "m", servedModel: "llama", route: "local", input: 10, output: 5, costNano: 0, savedNano: usdToNano(0.01) },
  { ts: "2026-12-09T11:00:00.000Z", type: "blocked", project: "api", provider: "openai", model: "m", status: 429, reason: "monthly cap" },
  { ts: "2026-12-09T11:30:00.000Z", type: "rejected", project: "api", provider: "openai", model: "x", status: 400, reason: "no price for model" },
  { ts: "2026-12-10T11:00:00.000Z", type: "request", project: "api", provider: "openai", model: "m", route: "upstream", costNano: usdToNano(0.25), estimated: true },
  { ts: "2026-12-10T12:00:00.000Z", type: "request", member: "sara", provider: "ollama", model: "llama", route: "share", input: 7, output: 9, costNano: 0 },
  { ts: "2026-12-10T12:00:01.000Z", type: "blocked", member: "omar", provider: "ollama", route: "share", reason: "queue full" },
  { ts: "2026-12-15T10:00:00.000Z", type: "request", project: "web", provider: "openai", model: "m", route: "upstream", costNano: usdToNano(9) },
  { ts: "not a date", type: "request", project: "web", costNano: 1 },
];

test("buildReport: one week, month to date, local, blocked, members", () => {
  const rep = buildReport(reportCfg(), RECORDS, { year: 2026, week: 50 });
  assert.equal(rep.week, "2026-W50");
  assert.equal(rep.from, "2026-12-07");
  assert.equal(rep.to, "2026-12-13");
  const web = rep.projects.find((p) => p.name === "web");
  assert.equal(web.spentNano, usdToNano(0.5));
  assert.equal(web.monthToDateNano, usdToNano(1.5));
  assert.equal(web.requests, 2);
  assert.equal(web.local, 1);
  assert.equal(web.savedNano, usdToNano(0.01));
  const api = rep.projects.find((p) => p.name === "api");
  assert.equal(api.blocked, 1);
  assert.equal(api.rejected, 1);
  assert.equal(api.estimated, 1);
  assert.deepEqual(rep.members.map((m) => [m.member, m.requests, m.busy]), [["sara", 1, 0], ["omar", 0, 1]]);
  assert.equal(rep.totals.spentNano, usdToNano(0.75));
});

test("renderMarkdown and renderJson", () => {
  const rep = buildReport(reportCfg(), RECORDS, { year: 2026, week: 50 });
  const md = renderMarkdown(rep);
  assert.match(md, /^# LLM cost report 2026-W50/);
  assert.match(md, /\| web \| \$0\.5000 \| \$1\.5000 \| \$5\.0000 \| 30% \| 2 \| 1 \| 0 \| 0 \|/);
  assert.match(md, /\| llama \| local \| 1 \|/);
  assert.match(md, /## Shared Ollama/);
  assert.match(md, /Blocked by a cap: 1\. Rejected \(no price, or a request the proxy cannot price\): 1\./);
  const j = JSON.parse(renderJson(rep));
  assert.equal(j.totals.spentUsd, 0.75);
  assert.equal(j.projects[0].monthlyCapUsd, 5);
  const empty = renderMarkdown(buildReport(reportCfg(), [], { year: 2026, week: 1 }));
  assert.match(empty, /No requests this week/);
  assert.doesNotMatch(empty, /Shared Ollama/);
});

test("writeMissingReports writes each finished week once, and nothing for an empty ledger", () => {
  const dir = tempDir();
  try {
    const cfg = validateConfig({ ...base(), dataDir: dir });
    const ledger = new Ledger(dir);
    const now = new Date("2026-12-16T09:00:00Z"); // week 51: last week is 50
    assert.deepEqual(writeMissingReports(cfg, ledger, now), []);
    for (const r of RECORDS) ledger.append(r);
    const files = writeMissingReports(cfg, ledger, now);
    // The first record is in week 49, so weeks 49 and 50 are written; week 51 is not over.
    assert.deepEqual(files.map((f) => f.slice(-11)), ["2026-W49.md", "2026-W50.md"]);
    const file = files[1];
    assert.match(readFileSync(file, "utf8"), /2026-W50/);
    assert.deepEqual(writeMissingReports(cfg, ledger, now), []);
    // The proxy was off for three weeks: every missing finished week is written.
    const later = writeMissingReports(cfg, ledger, new Date("2027-01-06T09:00:00Z")).map((f) => f.slice(-11));
    assert.deepEqual(later, ["2026-W51.md", "2026-W52.md", "2026-W53.md"]);
  } finally {
    removeDir(dir);
  }
});

test("Ledger skips broken lines", () => {
  const dir = tempDir();
  try {
    const l = new Ledger(dir);
    l.append({ ts: "2026-12-01T00:00:00Z", type: "request", project: "p", costNano: 1 });
    writeFileSync(l.file, readFileSync(l.file, "utf8") + '{"ts":"broken', { flag: "w" });
    assert.equal(l.read().length, 1);
  } finally {
    removeDir(dir);
  }
});

// ---------- CLI ----------

function run(args, opts = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", ...opts });
}

test("cli: help, version and unknown command", () => {
  assert.match(run(["--help"]).stdout, /Usage:/);
  assert.equal(run([]).status, 2);
  assert.match(run(["--version"]).stdout, /^\d+\.\d+\.\d+/);
  const bad = run(["fly"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown command/);
  assert.match(run(["report", "--week"]).stderr, /Missing value/);
});

test("cli: new-token prints a token and its hash; hash-token reads stdin", () => {
  const out = run(["new-token"]).stdout;
  const token = /token:\s+(\S+)/.exec(out)[1];
  const hash = /tokenSha256: ([a-f0-9]{64})/.exec(out)[1];
  assert.equal(sha256Hex(token), hash);
  assert.equal(execFileSync(process.execPath, [BIN, "hash-token"], { input: `${token}\n`, encoding: "utf8" }).trim(), hash);
  assert.equal(run(["hash-token"], { input: "" }).status, 1);
});

test("cli: check-config and report", () => {
  const dir = tempDir();
  try {
    const cfgFile = join(dir, "llm-cost-guard.json");
    writeFileSync(cfgFile, JSON.stringify({ ...base(), dataDir: "./data" }));
    const check = run(["check-config", "--config", cfgFile]);
    assert.equal(check.status, 0);
    assert.match(check.stdout, /OK: 1 project/);
    const ledger = new Ledger(join(dir, "data"));
    for (const r of RECORDS) ledger.append(r);
    const md = run(["report", "--config", cfgFile, "--week", "2026-W50"]);
    assert.equal(md.status, 0);
    assert.match(md.stdout, /\| web \| \$0\.5000/);
    const out = join(dir, "r.json");
    assert.equal(run(["report", "--config", cfgFile, "--week=2026-W50", "--json", "--out", out]).status, 0);
    assert.equal(JSON.parse(readFileSync(out, "utf8")).week, "2026-W50");
    writeFileSync(cfgFile, '{"projects": {"web": {"monthlyUsd": 1}}, "secret": "sk-test-FAKE-in-file"');
    const broken = run(["check-config", "--config", cfgFile]);
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /not valid JSON/);
    assert.doesNotMatch(broken.stderr, /sk-test-FAKE/);
    assert.equal(existsSync(join(dir, "data", "proxy.lock")), false);
  } finally {
    removeDir(dir);
  }
});

test("cli: start serves requests and stops cleanly", async () => {
  const dir = tempDir();
  try {
    const cfgFile = join(dir, "c.json");
    writeFileSync(cfgFile, JSON.stringify({ ...base(), listen: { port: 0 }, dataDir: "./data" }));
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [BIN, "start", "--config", cfgFile], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const url = await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => {
        out += d;
        const m = /listening on (http:\/\/\S+)/.exec(out);
        if (m && out.includes("Anthropic base URL")) resolve(m[1]);
      });
      child.on("exit", () => reject(new Error(`exited: ${out}`)));
    });
    assert.match(out, /web: OpenAI base URL http:\/\/127\.0\.0\.1:\d+\/p\/web\/v1, Anthropic base URL http:\/\/127\.0\.0\.1:\d+\/p\/web\n/);
    assert.equal(await (await fetch(`${url}/healthz`)).text(), "ok\n");
    child.kill();
    await new Promise((r) => child.on("exit", r));
  } finally {
    removeDir(dir);
  }
});
