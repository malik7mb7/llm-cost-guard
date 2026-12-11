// Read token usage from responses: plain JSON, server-sent events (OpenAI and
// Anthropic streaming) and newline-delimited JSON (Ollama native streaming).
// Usage is normalized to { input, output, cacheRead, cacheWrite }.

export function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
}

const int = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** OpenAI-style usage object -> normalized usage. Cached tokens are part of prompt_tokens. */
export function fromOpenAI(u) {
  if (!u || typeof u !== "object") return null;
  const prompt = int(u.prompt_tokens);
  const cached = Math.min(int(u.prompt_tokens_details?.cached_tokens), prompt);
  return { input: prompt - cached, output: int(u.completion_tokens), cacheRead: cached, cacheWrite: 0, cacheWrite1h: 0 };
}

/**
 * Anthropic usage object -> normalized usage. Cache tokens are separate from input_tokens.
 * `cache_creation` splits cache writes into 5-minute and 1-hour ones (1-hour costs more).
 */
export function fromAnthropic(u) {
  if (!u || typeof u !== "object") return null;
  const writes = int(u.cache_creation_input_tokens);
  const oneHour = Math.min(int(u.cache_creation?.ephemeral_1h_input_tokens), writes);
  return {
    input: int(u.input_tokens),
    output: int(u.output_tokens),
    cacheRead: int(u.cache_read_input_tokens),
    cacheWrite: writes - oneHour,
    cacheWrite1h: oneHour,
  };
}

/** Ollama native final object -> normalized usage. */
export function fromOllama(o) {
  if (!o || typeof o !== "object") return null;
  if (o.prompt_eval_count === undefined && o.eval_count === undefined) return null;
  return { input: int(o.prompt_eval_count), output: int(o.eval_count), cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
}

/** Usage from a complete (non-streaming) JSON response body. */
export function usageFromJson(kind, json) {
  if (!json || typeof json !== "object") return null;
  if (kind === "openai") return json.usage ? fromOpenAI(json.usage) : null;
  if (kind === "anthropic") return json.usage ? fromAnthropic(json.usage) : null;
  if (kind === "ollama") return fromOllama(json) ?? (json.usage ? fromOpenAI(json.usage) : null);
  return null;
}

/**
 * Splits a byte stream into server-sent events. push() returns the complete raw
 * event blocks (each ends with a blank line); flush() returns what is left.
 */
export class SseSplitter {
  #buf = "";
  #decoder = new TextDecoder();

  push(chunk) {
    this.#buf += this.#decoder.decode(chunk, { stream: true });
    const out = [];
    for (;;) {
      const m = /\r\n\r\n|\n\n|\r\r/.exec(this.#buf);
      if (!m) break;
      const end = m.index + m[0].length;
      out.push(this.#buf.slice(0, end));
      this.#buf = this.#buf.slice(end);
    }
    return out;
  }

  flush() {
    const rest = this.#buf + this.#decoder.decode();
    this.#buf = "";
    return rest;
  }
}

/** Parse one raw SSE block into { event, data } (data lines joined by "\n"). */
export function parseSseBlock(block) {
  let event = "message";
  const data = [];
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (!line || line.startsWith(":")) continue;
    const i = line.indexOf(":");
    const field = i === -1 ? line : line.slice(0, i);
    let value = i === -1 ? "" : line.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return { event, data: data.join("\n") };
}

/**
 * Tracks usage across a streamed response.
 * - OpenAI: the final chunk carries `usage` (requested with include_usage).
 * - Anthropic: message_start has the input side; message_delta counts are cumulative.
 * `complete` turns true only when the provider's end marker was seen.
 */
export class StreamTracker {
  constructor(kind) {
    this.kind = kind;
    this.usage = null;
    this.model = null; // model name the provider reports
    this.complete = false;
    this.error = false;
  }

  /** Feed one parsed SSE event. Returns true if it is an OpenAI usage-only chunk. */
  onEvent({ event, data }) {
    if (this.kind === "openai") {
      if (data === "[DONE]") {
        this.complete = true;
        return false;
      }
      let json;
      try {
        json = JSON.parse(data);
      } catch {
        return false;
      }
      if (json?.error) this.error = true;
      if (typeof json?.model === "string" && !this.model) this.model = json.model;
      if (json?.usage) {
        this.usage = fromOpenAI(json.usage);
        return Array.isArray(json.choices) && json.choices.length === 0;
      }
      return false;
    }
    // Anthropic
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      return false;
    }
    const type = json?.type ?? event;
    if (type === "message_start" && json.message) {
      if (typeof json.message.model === "string") this.model = json.message.model;
      if (json.message.usage) this.usage = fromAnthropic(json.message.usage);
    } else if (type === "message_delta" && json.usage) {
      // Cumulative counts: later values replace earlier ones, field by field.
      const u = fromAnthropic(json.usage);
      const prev = this.usage ?? emptyUsage();
      const writesGiven = json.usage.cache_creation_input_tokens !== undefined;
      this.usage = {
        input: json.usage.input_tokens !== undefined ? u.input : prev.input,
        output: json.usage.output_tokens !== undefined ? u.output : prev.output,
        cacheRead: json.usage.cache_read_input_tokens !== undefined ? u.cacheRead : prev.cacheRead,
        cacheWrite: writesGiven ? u.cacheWrite : prev.cacheWrite,
        cacheWrite1h: writesGiven ? u.cacheWrite1h : prev.cacheWrite1h,
      };
    } else if (type === "message_stop") {
      this.complete = true;
    } else if (type === "error") {
      this.error = true;
    }
    return false;
  }
}

/** Tracks usage in Ollama native NDJSON streams (last object has done: true). */
export class NdjsonTracker {
  #buf = "";
  #decoder = new TextDecoder();
  usage = null;
  complete = false;

  push(chunk) {
    this.#buf += this.#decoder.decode(chunk, { stream: true });
    let i;
    while ((i = this.#buf.indexOf("\n")) !== -1) {
      this.#line(this.#buf.slice(0, i));
      this.#buf = this.#buf.slice(i + 1);
    }
  }

  flush() {
    this.#line(this.#buf + this.#decoder.decode());
    this.#buf = "";
  }

  #line(line) {
    line = line.trim();
    if (!line) return;
    let json;
    try {
      json = JSON.parse(line);
    } catch {
      return;
    }
    if (json.done === true) {
      this.complete = true;
      this.usage = fromOllama(json) ?? this.usage;
    }
  }
}
