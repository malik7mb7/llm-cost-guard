#!/usr/bin/env node
// Try llm-cost-guard without any API key: this starts a fake OpenAI-compatible
// server on this machine, puts the proxy in front of it with a tiny cap, sends
// requests until the cap stops them, and prints the weekly report.
//
//   node examples/demo.mjs

import { createServer } from "node:http";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { validateConfig } from "../src/config.mjs";
import { buildReport, isoWeek, renderMarkdown } from "../src/report.mjs";
import { createGuard } from "../src/server.mjs";

const dataDir = resolve("llm-cost-guard-demo");
rmSync(dataDir, { recursive: true, force: true });

// A fake upstream that always answers with 200 input and 300 output tokens.
const fake = createServer(async (req, res) => {
  for await (const _ of req);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "Hello!" } }], usage: { prompt_tokens: 200, completion_tokens: 300 } }));
});
fake.listen(0, "127.0.0.1");
await once(fake, "listening");

const cfg = validateConfig({
  listen: { port: 0 },
  dataDir,
  upstreams: { openai: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1` } },
  prices: { "demo-model": { input: 2, output: 8 } },
  projects: { demo: { monthlyUsd: 0.01 } },
});
const guard = createGuard(cfg, { log: () => {}, reports: false });
const { port } = await guard.listen();

for (let i = 1; i <= 6; i++) {
  const res = await fetch(`http://127.0.0.1:${port}/p/demo/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer demo-key-not-real" },
    body: JSON.stringify({ model: "demo-model", max_tokens: 300, messages: [{ role: "user", content: "Say hello" }] }),
  });
  const body = await res.json();
  console.log(`request ${i}: ${res.status} ${res.status === 200 ? body.choices[0].message.content : body.error.message}`);
}

console.log("");
process.stdout.write(renderMarkdown(buildReport(cfg, guard.ledger.read(), isoWeek(new Date()))));

await guard.close();
fake.close();
rmSync(dataDir, { recursive: true, force: true });
