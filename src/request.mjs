// Read a chat request: how big it can be, how much output it may produce,
// and whether it is "easy" enough for a local model.

// Image parts: the provider scales every image down to a bounded size, so each one
// counts a fixed allowance (`mediaTokens`) whatever its byte size.
const IMAGE_PART_TYPES = new Set(["image_url", "input_image", "image"]);
// Parts that are not plain text. Used only to keep such requests away from the local model.
const MEDIA_PART_TYPES = new Set([...IMAGE_PART_TYPES, "input_audio", "file", "input_file", "document", "container_upload"]);

// Fixed allowance on top of the byte count: per-request formatting, and the hidden
// system text that providers add when tools are present (larger for built-in tools).
const BASE_OVERHEAD_TOKENS = 64;
const TOOLS_OVERHEAD_TOKENS = 4096;

// Default allowance per image. The largest documented cost of one image for the models in the
// example config: gpt-4o-mini at high detail, 2,833 base tokens plus 8 tiles of 5,667 tokens
// (an image scaled to 768 x 2048 px) = 48,169. Claude models use at most 4,784 visual tokens.
export const DEFAULT_MEDIA_TOKENS = 48_200;
// Default allowance for the text extracted from one PDF page: the top of the 1,500 to 3,000
// tokens per page that Anthropic documents for typical pages.
export const DEFAULT_PDF_PAGE_TEXT_TOKENS = 3000;

// Anthropic tool types that run on the client: their results come back in a later request,
// where they are counted. Any other typed tool runs on the provider's side.
const CLIENT_TOOL_TYPE_RE = /^(custom|bash_|text_editor_|computer_|memory_)/;

/** Walk any JSON value; call visit(node) for every object. */
function walk(value, visit) {
  if (Array.isArray(value)) {
    for (const v of value) walk(v, visit);
  } else if (value && typeof value === "object") {
    visit(value);
    for (const v of Object.values(value)) walk(v, visit);
  }
}

function isType(node, set) {
  return typeof node.type === "string" && set.has(node.type);
}

function contentNodes(body, visit) {
  walk(body.messages, visit);
  walk(body.system, visit);
}

/** Number of image, audio, file or document parts in the request. */
export function countMedia(body) {
  let n = 0;
  contentNodes(body, (node) => {
    if (isType(node, MEDIA_PART_TYPES)) n++;
  });
  return n;
}

/**
 * Things that make the provider add input of a size the proxy cannot see: documents or files
 * referenced by URL or file ID, MCP servers, and provider-side tools (web search, web fetch,
 * code execution). Returns a list of short descriptions, one per item.
 */
export function externalInputs(kind, body) {
  const out = [];
  contentNodes(body, (node) => {
    if (node.type === "document" && node.source && (node.source.type === "url" || node.source.type === "file")) out.push(`document by ${node.source.type}`);
    else if (node.type === "container_upload") out.push("container upload");
    else if (node.type === "file" && node.file && typeof node.file === "object" && node.file.file_data === undefined) out.push("file by ID");
    else if (node.type === "input_file" && node.file_data === undefined) out.push("file by ID or URL");
  });
  contentParts(body, (part) => {
    const pdf = pdfData(part);
    if (pdf !== null && countPdfPages(pdf) === null) out.push("PDF with a page count the proxy cannot read");
  });
  if (Array.isArray(body.mcp_servers) && body.mcp_servers.length) out.push("MCP servers");
  if (body.container) out.push("container");
  if (kind === "anthropic" && Array.isArray(body.tools)) {
    for (const t of body.tools) if (t && typeof t.type === "string" && !CLIENT_TOOL_TYPE_RE.test(t.type)) out.push(`provider tool ${String(t.type).slice(0, 40)}`);
  }
  if (kind === "openai" && body.web_search_options) out.push("web search");
  return out;
}

/**
 * Visit every content part of the request: the items of `messages[].content` and `system`
 * when they are lists, and the items of a `tool_result` part's `content` list. Only these are
 * parts the provider reads as images or documents; an object with `type: "image"` anywhere
 * else (tool arguments, tool schemas, response formats) is plain JSON text to the model.
 */
function contentParts(body, visit) {
  const parts = (list) => {
    if (!Array.isArray(list)) return;
    for (const part of list) {
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      visit(part);
      if (part.type === "tool_result") parts(part.content);
    }
  };
  if (Array.isArray(body.messages)) for (const m of body.messages) if (m && typeof m === "object") parts(m.content);
  parts(body.system);
}

/**
 * For a real image part, the image payload that the provider replaces with a fixed number of
 * visual tokens: returns [holder, key] for the base64 or data-URL string, or null.
 */
function imagePayload(part) {
  if (part.type === "image" && part.source && typeof part.source === "object" && part.source.type === "base64" && typeof part.source.data === "string") return [part.source, "data"];
  if (part.type === "image_url" && part.image_url && typeof part.image_url === "object" && typeof part.image_url.url === "string" && /^data:/i.test(part.image_url.url)) return [part.image_url, "url"];
  if (part.type === "image_url" && typeof part.image_url === "string" && /^data:/i.test(part.image_url)) return [part, "image_url"];
  if (part.type === "input_image" && typeof part.image_url === "string" && /^data:/i.test(part.image_url)) return [part, "image_url"];
  return null;
}

/** The base64 text of a PDF part, or null when the part is not a base64 PDF. */
function pdfData(part) {
  if (part.type === "document" && part.source && typeof part.source === "object" && part.source.type === "base64" && typeof part.source.data === "string") {
    return part.source.media_type === undefined || /pdf/i.test(String(part.source.media_type)) ? part.source.data : null;
  }
  const isPdf = (data, name) => /^data:application\/pdf/i.test(data) || (!/^data:/i.test(data) && /\.pdf$/i.test(String(name ?? "")));
  if (part.type === "file" && part.file && typeof part.file === "object" && typeof part.file.file_data === "string") {
    return isPdf(part.file.file_data, part.file.filename) ? part.file.file_data : null;
  }
  if (part.type === "input_file" && typeof part.file_data === "string") return isPdf(part.file_data, part.filename) ? part.file_data : null;
  return null;
}

/**
 * Number of pages in a base64 PDF (a `data:` prefix is allowed): the larger of the number of
 * `/Type /Page` objects and the largest `/Count` of a page tree. Returns null when neither can
 * be read, for example when the page objects sit in compressed object streams.
 */
export function countPdfPages(data) {
  const b64 = String(data).replace(/^data:[^,]*,/i, "");
  if (!/^[A-Za-z0-9+/=\s_-]+$/.test(b64)) return null;
  const text = Buffer.from(b64, "base64").toString("latin1");
  const pages = (text.match(/\/Type\s*\/Page(?![A-Za-z])/g) ?? []).length;
  let count = 0;
  for (const obj of text.split(/\bendobj\b/)) {
    if (!/\/Type\s*\/Pages\b/.test(obj)) continue;
    for (const m of obj.matchAll(/\/Count\s+(\d+)/g)) count = Math.max(count, Number(m[1]));
  }
  const n = Math.max(pages, count);
  return n > 0 ? n : null;
}

/** Copy of the body without the payloads of real image parts; everything else stays. */
function withoutImageData(body) {
  const copy = JSON.parse(JSON.stringify(body));
  contentParts(copy, (part) => {
    const at = imagePayload(part);
    if (at) at[0][at[1]] = "";
  });
  return copy;
}

/**
 * Upper bound on input tokens. Every token of a byte-level BPE tokenizer covers at least one
 * byte, so the UTF-8 size of the request (JSON keys and quotes included) bounds the tokens of
 * all text, including text documents and base64 files. Only the payload of a real image part
 * (a base64 source or a data URL in a content part) is left out of the byte count; each image
 * part counts `mediaTokens` instead. A base64 PDF also counts, per page, one page image
 * (`mediaTokens`) and `pdfPageTextTokens` of extracted text. Each external input (see
 * externalInputs) counts `externalTokens`; plus a fixed overhead.
 */
export function inputTokensUpperBound(body, { mediaTokens = DEFAULT_MEDIA_TOKENS, pdfPageTextTokens = DEFAULT_PDF_PAGE_TEXT_TOKENS, externalTokens = 0, kind = "openai" } = {}) {
  const text = JSON.stringify(withoutImageData(body));
  let bound = Buffer.byteLength(text, "utf8") + BASE_OVERHEAD_TOKENS;
  contentParts(body, (part) => {
    if (isType(part, IMAGE_PART_TYPES)) bound += mediaTokens;
    const pdf = pdfData(part);
    if (pdf !== null) bound += (countPdfPages(pdf) ?? 0) * (mediaTokens + pdfPageTextTokens);
  });
  const external = externalInputs(kind, body);
  bound += external.length * externalTokens;
  if (hasTools(body) || external.length) bound += TOOLS_OVERHEAD_TOKENS;
  return bound;
}

/** Rough input size (about 4 characters per token), used only to decide routing. */
export function roughInputTokens(body) {
  let chars = 0;
  const add = (v) => {
    if (typeof v === "string") chars += v.length;
    else walk(v, (node) => {
      if (typeof node.text === "string") chars += node.text.length;
      if (typeof node.content === "string") chars += node.content.length;
    });
  };
  add(body.system);
  for (const m of Array.isArray(body.messages) ? body.messages : []) add(typeof m?.content === "string" ? m.content : m?.content);
  return Math.ceil(chars / 4);
}

export function hasTools(body) {
  return Boolean(
    (Array.isArray(body.tools) && body.tools.length) ||
      (Array.isArray(body.functions) && body.functions.length) ||
      body.tool_choice ||
      body.function_call,
  );
}

/** Requested maximum output tokens, or null when the request does not set one. */
export function requestedMaxOutput(kind, body) {
  const ok = (v) => Number.isInteger(v) && v > 0;
  if (kind !== "openai") return ok(body.max_tokens) ? body.max_tokens : null;
  // Both fields may be sent; a provider may honor either, so the larger one bounds the cost.
  const vals = [body.max_completion_tokens, body.max_tokens].filter(ok);
  return vals.length ? Math.max(...vals) : null;
}

/** A message when the client sent an output limit that is not a whole number above 0, else null. */
export function outputLimitProblem(kind, body) {
  const fields = kind === "openai" ? ["max_completion_tokens", "max_tokens"] : ["max_tokens"];
  for (const f of fields) {
    const v = body[f];
    if (v === undefined || v === null) continue;
    if (!Number.isInteger(v) || v <= 0) return `${f} must be a whole number above 0`;
  }
  return null;
}

/**
 * Make sure the request carries an output limit in the field the upstream reads, so the worst
 * case is really bounded. `field` (OpenAI-compatible only): "max_completion_tokens" (default,
 * for OpenAI, which reads both fields), "max_tokens" for servers that know only that field, or
 * "both".
 */
export function ensureMaxOutput(kind, body, fallback, field = "max_completion_tokens") {
  const limit = requestedMaxOutput(kind, body) ?? fallback;
  if (kind !== "openai") {
    body.max_tokens = limit;
    return limit;
  }
  // Default: OpenAI reads either field, so a limit the client sent is enough.
  if (field === "max_completion_tokens") {
    if (requestedMaxOutput(kind, body) === null) body.max_completion_tokens = limit;
    return limit;
  }
  const targets = field === "both" ? ["max_completion_tokens", "max_tokens"] : [field];
  // The value already sent in a field the upstream reads stays; a missing one gets the limit.
  for (const f of targets) if (!(Number.isInteger(body[f]) && body[f] > 0)) body[f] = limit;
  return Math.max(...targets.map((f) => body[f]), limit);
}

/**
 * Request fields that change which model answers or what it costs, in ways the proxy cannot
 * price: OpenAI's priority tier, model fallback lists, Anthropic fast mode and US-only
 * inference, and OpenAI audio output. Returns a message or null.
 */
export function unpriceableField(kind, body) {
  if (kind === "openai" && body.service_tier !== undefined && !["auto", "default", "flex"].includes(body.service_tier)) {
    return `service_tier "${String(body.service_tier).slice(0, 20)}" has its own prices, which the proxy does not know`;
  }
  if (body.models !== undefined) return "a \"models\" fallback list can pick a model with another price";
  if (body.route !== undefined) return "\"route\" can pick a model with another price";
  // Anthropic fast mode has its own, higher prices.
  if (body.speed !== undefined && body.speed !== "standard") return `speed "${String(body.speed).slice(0, 20)}" has its own prices, which the proxy does not know`;
  // Anthropic US-only inference costs 1.1 times the standard prices.
  if (body.inference_geo !== undefined && body.inference_geo !== "global") return `inference_geo "${String(body.inference_geo).slice(0, 20)}" changes the prices, which the proxy does not know`;
  // OpenAI audio output is billed at audio token prices.
  if (kind === "openai" && ((Array.isArray(body.modalities) && body.modalities.includes("audio")) || body.audio !== undefined)) {
    return "audio output has its own token prices, which the proxy does not know";
  }
  return null;
}

/** Number of choices the request asks for (OpenAI `n`). Each one is billed. */
export function choiceCount(kind, body) {
  if (kind !== "openai") return 1;
  const n = body.n;
  return Number.isInteger(n) && n > 1 ? n : 1;
}

/**
 * Decide if a request may go to the local model. Returns { easy, reason }.
 * `routing` is the project's routing config.
 */
export function classify(kind, body, routing) {
  if (!routing) return { easy: false, reason: "routing off" };
  if (Array.isArray(routing.models) && routing.models.length && !routing.models.some((m) => (m.endsWith("*") ? body.model.startsWith(m.slice(0, -1)) : m === body.model))) {
    return { easy: false, reason: "model not in routing list" };
  }
  if (hasTools(body)) return { easy: false, reason: "uses tools" };
  if (countMedia(body) > 0) return { easy: false, reason: "has images or files" };
  if (externalInputs(kind, body).length) return { easy: false, reason: "uses external inputs" };
  if (choiceCount(kind, body) > 1) return { easy: false, reason: "asks for several choices" };
  if (kind === "openai" && body.response_format && body.response_format.type === "json_schema") {
    return { easy: false, reason: "asks for a JSON schema" };
  }
  if (kind === "anthropic" && body.thinking && body.thinking.type !== "disabled") {
    return { easy: false, reason: "asks for extended thinking" };
  }
  const maxOut = requestedMaxOutput(kind, body);
  if (maxOut === null || maxOut > routing.maxOutputTokens) return { easy: false, reason: "output limit too large or missing" };
  if (roughInputTokens(body) > routing.maxInputTokens) return { easy: false, reason: "input too long" };
  return { easy: true, reason: "small text request" };
}
