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

function countImages(body) {
  let n = 0;
  contentNodes(body, (node) => {
    if (isType(node, IMAGE_PART_TYPES)) n++;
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
  if (Array.isArray(body.mcp_servers) && body.mcp_servers.length) out.push("MCP servers");
  if (body.container) out.push("container");
  if (kind === "anthropic" && Array.isArray(body.tools)) {
    for (const t of body.tools) if (t && typeof t.type === "string" && !CLIENT_TOOL_TYPE_RE.test(t.type)) out.push(`provider tool ${String(t.type).slice(0, 40)}`);
  }
  if (kind === "openai" && body.web_search_options) out.push("web search");
  return out;
}

/** Copy of the body with image data removed, so base64 pixels do not count as text. */
function withoutImageData(body) {
  return JSON.parse(JSON.stringify(body), (key, value) => {
    if (value && typeof value === "object" && !Array.isArray(value) && isType(value, IMAGE_PART_TYPES)) return { type: value.type };
    return value;
  });
}

/**
 * Upper bound on input tokens. Every token of a byte-level BPE tokenizer covers at least one
 * byte, so the UTF-8 size of the request (JSON keys and quotes included) bounds the tokens of
 * all text, including text documents and base64 files. Images count `mediaTokens` each;
 * each external input (see externalInputs) counts `externalTokens`; plus a fixed overhead.
 */
export function inputTokensUpperBound(body, { mediaTokens = 3000, externalTokens = 0, kind = "openai" } = {}) {
  const text = JSON.stringify(withoutImageData(body));
  let bound = Buffer.byteLength(text, "utf8") + BASE_OVERHEAD_TOKENS;
  bound += countImages(body) * mediaTokens;
  bound += externalInputs(kind, body).length * externalTokens;
  if (hasTools(body) || externalInputs(kind, body).length) bound += TOOLS_OVERHEAD_TOKENS;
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

/** Make sure the request carries an output limit, so the worst case is really bounded. */
export function ensureMaxOutput(kind, body, fallback) {
  const current = requestedMaxOutput(kind, body);
  if (current !== null) return current;
  if (kind === "openai") body.max_completion_tokens = fallback;
  else body.max_tokens = fallback;
  return fallback;
}

/**
 * Request fields that change which model answers or what it costs, in ways the proxy cannot
 * price: OpenAI's priority tier and model fallback lists. Returns a message or null.
 */
export function unpriceableField(kind, body) {
  if (kind === "openai" && body.service_tier !== undefined && !["auto", "default", "flex"].includes(body.service_tier)) {
    return `service_tier "${String(body.service_tier).slice(0, 20)}" has its own prices, which the proxy does not know`;
  }
  if (body.models !== undefined) return "a \"models\" fallback list can pick a model with another price";
  if (body.route !== undefined) return "\"route\" can pick a model with another price";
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
