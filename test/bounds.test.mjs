// Input bound, PDF pages, price-changing fields and output limits (release 0.1.1).

import { test } from "node:test";
import assert from "node:assert/strict";
import { countPdfPages, externalInputs, inputTokensUpperBound, unpriceableField, outputLimitProblem, ensureMaxOutput } from "../src/request.mjs";

const big = "x".repeat(200_000);
const bytes = (b) => Buffer.byteLength(JSON.stringify(b), "utf8");

// ---------- the bound counts every byte that is not an image payload ----------

test("text under an object with type image inside tool_use.input is counted", () => {
  const body = {
    model: "m",
    max_tokens: 10,
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "tool_use", id: "t", name: "gen", input: { type: "image", prompt: big } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] },
    ],
  };
  assert.ok(inputTokensUpperBound(body, { kind: "anthropic" }) >= bytes(body));
});

test("text under an object with type image inside response_format is counted", () => {
  const body = {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    response_format: { type: "json_schema", json_schema: { name: "s", schema: { type: "object", properties: { a: { type: "string", default: { type: "image", note: big } } } } } },
  };
  assert.ok(inputTokensUpperBound(body) >= bytes(body));
});

test("text under image-typed objects in tools and functions is counted", () => {
  const tools = { model: "m", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "f", parameters: { type: "image_url", description: big } } }] };
  assert.ok(inputTokensUpperBound(tools) >= bytes(tools));
  const fns = { model: "m", messages: [{ role: "user", content: "hi" }], functions: [{ name: "f", parameters: { type: "input_image", description: big } }] };
  assert.ok(inputTokensUpperBound(fns) >= bytes(fns));
});

test("extra text fields on a real image part are counted; only the image data is not", () => {
  const data = "A".repeat(300_000);
  const body = { model: "m", messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data }, note: big }] }] };
  const bound = inputTokensUpperBound(body, { kind: "anthropic", mediaTokens: 1000 });
  assert.ok(bound >= big.length + 1000, `bound ${bound}`);
  assert.ok(bound < data.length, `bound ${bound} should not count the base64 pixels`);
});

test("real image parts: data URLs and base64 sources are not counted by size", () => {
  const data = "A".repeat(300_000);
  const openai = { model: "m", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${data}`, detail: "high" } }] }] };
  assert.ok(inputTokensUpperBound(openai, { mediaTokens: 1000 }) < 2000);
  const responses = { model: "m", messages: [{ role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${data}` }] }] };
  assert.ok(inputTokensUpperBound(responses, { mediaTokens: 1000 }) < 2000);
  const inToolResult = { model: "m", messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }] }] }] };
  assert.ok(inputTokensUpperBound(inToolResult, { kind: "anthropic", mediaTokens: 1000 }) < 2000);
  const inSystem = { model: "m", system: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }], messages: [{ role: "user", content: "hi" }] };
  assert.ok(inputTokensUpperBound(inSystem, { kind: "anthropic", mediaTokens: 1000 }) < 2000);
});

test("an image-typed object that is not a content part counts by size, not as an image", () => {
  const data = "A".repeat(300_000);
  const body = { model: "m", max_tokens: 10, messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "x", input: { type: "image", source: { type: "base64", data } } }] }] };
  assert.ok(inputTokensUpperBound(body, { kind: "anthropic", mediaTokens: 1000 }) >= bytes(body));
});

test("each real image adds mediaTokens", () => {
  const part = { type: "image_url", image_url: { url: "https://example.com/a.png" } };
  const one = { model: "m", messages: [{ role: "user", content: [part] }] };
  const two = { model: "m", messages: [{ role: "user", content: [part, part] }] };
  const d = inputTokensUpperBound(two, { mediaTokens: 7000 }) - inputTokensUpperBound(one, { mediaTokens: 7000 });
  assert.ok(d >= 7000, `difference ${d}`);
});

// ---------- PDF pages ----------

function pdf(pages, { compressed = false } = {}) {
  if (compressed) return "%PDF-1.7\n1 0 obj << /Type /ObjStm /N 3 /Length 9 /Filter /FlateDecode >> stream\nxxxxxxxxx\nendstream endobj\n%%EOF\n";
  let s = "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n";
  s += `2 0 obj << /Type /Pages /Kids [] /Count ${pages} >> endobj\n`;
  for (let i = 0; i < pages; i++) s += `${3 + i} 0 obj << /Type /Page /Parent 2 0 R >> endobj\n`;
  return s + "%%EOF\n";
}
const b64 = (s) => Buffer.from(s, "latin1").toString("base64");

test("countPdfPages reads /Type /Page objects and /Count, and gives null when it cannot", () => {
  assert.equal(countPdfPages(b64(pdf(3))), 3);
  assert.equal(countPdfPages(`data:application/pdf;base64,${b64(pdf(12))}`), 12);
  assert.equal(countPdfPages(b64(pdf(0, { compressed: true }))), null);
  assert.equal(countPdfPages("not base64 at all %%%"), null);
});

test("a base64 PDF adds an allowance per page (page image plus page text)", () => {
  const doc = (pages) => ({ model: "m", max_tokens: 10, messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: b64(pdf(pages)) } }] }] });
  const opts = { kind: "anthropic", mediaTokens: 1568, pdfPageTextTokens: 3000 };
  const d = inputTokensUpperBound(doc(40), opts) - inputTokensUpperBound(doc(1), opts);
  assert.ok(d >= 39 * (1568 + 3000), `difference ${d}`);
  const file = (pages) => ({ model: "m", messages: [{ role: "user", content: [{ type: "file", file: { filename: "a.pdf", file_data: `data:application/pdf;base64,${b64(pdf(pages))}` } }] }] });
  const d2 = inputTokensUpperBound(file(40), opts) - inputTokensUpperBound(file(1), { ...opts, kind: "openai" });
  assert.ok(d2 >= 39 * (1568 + 3000), `difference ${d2}`);
});

test("a base64 PDF whose pages cannot be counted is an external input", () => {
  const body = { model: "m", max_tokens: 10, messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: b64(pdf(0, { compressed: true })) } }] }] };
  assert.deepEqual(externalInputs("anthropic", body), ["PDF with a page count the proxy cannot read"]);
  const ok = { model: "m", max_tokens: 10, messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: b64(pdf(2)) } }] }] };
  assert.deepEqual(externalInputs("anthropic", ok), []);
});

// ---------- fields that change the price ----------

test("Anthropic fast mode and US-only inference are refused", () => {
  assert.match(unpriceableField("anthropic", { speed: "fast" }), /speed/);
  assert.equal(unpriceableField("anthropic", { speed: "standard" }), null);
  assert.match(unpriceableField("anthropic", { inference_geo: "us" }), /inference_geo/);
  assert.equal(unpriceableField("anthropic", { inference_geo: "global" }), null);
});

test("OpenAI audio output is refused", () => {
  assert.match(unpriceableField("openai", { modalities: ["text", "audio"] }), /audio/);
  assert.match(unpriceableField("openai", { audio: { voice: "alloy", format: "wav" } }), /audio/);
  assert.equal(unpriceableField("openai", { modalities: ["text"] }), null);
});

// ---------- output limit ----------

test("a non-integer or non-positive output limit is a problem", () => {
  assert.match(outputLimitProblem("openai", { max_tokens: 1.5 }), /max_tokens/);
  assert.match(outputLimitProblem("openai", { max_completion_tokens: 0 }), /max_completion_tokens/);
  assert.match(outputLimitProblem("anthropic", { max_tokens: "100" }), /max_tokens/);
  assert.equal(outputLimitProblem("openai", { max_tokens: 100 }), null);
  assert.equal(outputLimitProblem("openai", {}), null);
});

test("ensureMaxOutput writes the field the upstream reads", () => {
  const a = {};
  ensureMaxOutput("openai", a, 500, "max_tokens");
  assert.deepEqual(a, { max_tokens: 500 });
  const b = {};
  ensureMaxOutput("openai", b, 500, "both");
  assert.deepEqual(b, { max_completion_tokens: 500, max_tokens: 500 });
  const c = {};
  ensureMaxOutput("openai", c, 500);
  assert.deepEqual(c, { max_completion_tokens: 500 });
  // The limit the upstream reads must be set even when the client sent the other field.
  const d = { max_completion_tokens: 300 };
  assert.equal(ensureMaxOutput("openai", d, 500, "max_tokens"), 300);
  assert.equal(d.max_tokens, 300);
});
