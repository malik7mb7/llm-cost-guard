#!/usr/bin/env node
// llm-cost-guard command line.

import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { ConfigError, configWarnings, loadConfig } from "../src/config.mjs";
import { Ledger, effectiveRecords } from "../src/ledger.mjs";
import { buildReport, parseWeek, renderJson, renderMarkdown, weekStart } from "../src/report.mjs";
import { createGuard, sha256Hex } from "../src/server.mjs";

const HELP = `llm-cost-guard: local proxy with spending caps for LLM APIs

Usage:
  llm-cost-guard start [--config FILE] [--quiet]
  llm-cost-guard check-config [--config FILE]
  llm-cost-guard report [--config FILE] [--week 2026-W50|this|last] [--json] [--out FILE]
  llm-cost-guard new-token
  llm-cost-guard hash-token < token.txt

Options:
  --config FILE   Config file (default: llm-cost-guard.json)
  --week WEEK     ISO week for the report (default: last)
  --json          Report as JSON instead of Markdown
  --out FILE      Write the report to FILE instead of the screen
  --quiet         Do not print one line per request
  -h, --help      Show this help
  -v, --version   Show the version
`;

export function parseArgs(argv) {
  const opts = { command: null, config: "llm-cost-guard.json", week: undefined, json: false, out: null, quiet: false, help: false, version: false };
  const takes = { "--config": "config", "--week": "week", "--out": "out" };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let value;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq !== -1) [a, value] = [a.slice(0, eq), a.slice(eq + 1)];
    if (takes[a]) {
      if (value === undefined) {
        value = argv[++i];
        if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${a}`);
      }
      opts[takes[a]] = value;
    } else if (a === "--json") opts.json = true;
    else if (a === "--quiet") opts.quiet = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "-v" || a === "--version") opts.version = true;
    else if (!a.startsWith("-") && !opts.command) opts.command = a;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function version() {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  return pkg.version;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.version) {
    console.log(version());
    return 0;
  }
  if (opts.help || !opts.command) {
    process.stdout.write(HELP);
    return opts.help ? 0 : 2;
  }

  switch (opts.command) {
    case "new-token": {
      const token = `lcg_${randomBytes(24).toString("base64url")}`;
      console.log(`token:       ${token}`);
      console.log(`tokenSha256: ${sha256Hex(token)}`);
      console.log("Give the token to the person who uses it. Put only tokenSha256 in the config file.");
      return 0;
    }
    case "hash-token": {
      const token = readFileSync(0, "utf8").trim();
      if (!token) throw new Error("Send the token on standard input, for example: llm-cost-guard hash-token < token.txt");
      console.log(sha256Hex(token));
      return 0;
    }
    case "check-config": {
      const cfg = loadConfig(opts.config);
      console.log(`OK: ${Object.keys(cfg.projects).length} project(s), ${Object.keys(cfg.prices).length} price(s), listening on ${cfg.listen.host}:${cfg.listen.port}`);
      for (const w of configWarnings(cfg)) console.log(`warning: ${w}`);
      return 0;
    }
    case "report": {
      const cfg = loadConfig(opts.config);
      const week = parseWeek(opts.week);
      const rep = buildReport(cfg, effectiveRecords(new Ledger(cfg.dataDir).read({ since: weekStart(week.year, week.week) })), week);
      const text = opts.json ? renderJson(rep) : renderMarkdown(rep);
      if (opts.out) writeFileSync(opts.out, text);
      else process.stdout.write(text);
      return 0;
    }
    case "start": {
      const cfg = loadConfig(opts.config);
      for (const w of configWarnings(cfg)) console.error(`warning: ${w}`);
      const guard = createGuard(cfg, { log: opts.quiet ? () => {} : (line) => console.log(line) });
      const addr = await guard.listen();
      const host = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
      const root = `http://${host}:${addr.port}`;
      const lines = [`llm-cost-guard listening on ${root}`];
      for (const name of Object.keys(cfg.projects)) lines.push(`  ${name}: OpenAI base URL ${root}/p/${name}/v1, Anthropic base URL ${root}/p/${name}`);
      if (cfg.ollamaShare) lines.push(`  shared Ollama: ${root}/ollama`);
      console.log(lines.join("\n"));
      let stopping = false;
      const stop = async () => {
        if (stopping) {
          // Second Ctrl+C: stop now. Requests still running stay as reservations in the
          // ledger and are counted at their worst-case cost on the next start.
          process.exit(1);
        }
        stopping = true;
        console.log(`stopping: waiting for ${guard.inflight} running request(s), up to ${cfg.defaults.shutdownGraceMs} ms (Ctrl+C again to stop now)`);
        await guard.close();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return null; // keep running
    }
    default:
      throw new Error(`Unknown command: ${opts.command}. Run llm-cost-guard --help`);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== null) process.exitCode = code;
  },
  (err) => {
    console.error(`error: ${err instanceof ConfigError || err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
