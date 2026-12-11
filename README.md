# llm-cost-guard

A small local proxy for OpenAI-compatible, Anthropic and Ollama APIs that puts a hard spending cap on each project, sends easy requests to a free local model, and writes a weekly cost report.

```text
request 1: 200 Hello!
request 2: 200 Hello!
request 3: 200 Hello!
request 4: 429 Spending cap reached for project "demo" (monthly cap). This request could cost up to $0.0027; $0.0016 is left.
```

## Why llm-cost-guard

Provider dashboards tell you what you spent after the fact. A loop with a bug, a streaming job left running, or a script with the wrong model name can burn through a month of budget before anyone looks. llm-cost-guard sits between your apps and the API and refuses a request **before** it goes out if it could push a project past its cap.

- **A hard cap per project.** A monthly cap and an optional daily cap, in US dollars, in UTC. The cap holds with many requests at once, with streaming, and across a crash or restart.
- **Easy requests go to a local model.** Short requests without tools or images can go to Ollama for free, with automatic fallback to the paid API.
- **One Ollama machine for a team.** Each member gets a token, a fair queue serves members in turn, and limits stop one member from holding the machine.
- **A weekly Markdown report.** Spend against the cap, requests, blocked and rejected requests, local versus paid, and top models.
- **Small and readable.** Plain Node.js, zero dependencies, one JSON config file, an append-only ledger.

## Requirements

- Node.js 22 or newer. Works on Windows, macOS and Linux.
- An OpenAI or Anthropic API key (or any OpenAI-compatible API) for paid requests.
- [Ollama](https://ollama.com) only if you want local routing or a shared Ollama machine.

> **Status:** version 0.1.1. It is not published on npm. Run it from a clone of this repository. The tests pass in CI on Ubuntu, Windows and macOS with Node.js 22 and 24. The tests use fake upstream servers, so the real provider APIs are not part of CI.

## Quick start

1. Clone the repository. There is nothing to install.

   ```bash
   git clone --branch v0.1.1 https://github.com/malik7mb7/llm-cost-guard.git
   cd llm-cost-guard
   ```

2. Try it with no API key. [examples/demo.mjs](examples/demo.mjs) starts a fake OpenAI-compatible server on your machine, puts the proxy in front of it with a cap of one cent, and sends requests until the cap stops them. Nothing goes to the internet.

   ```bash
   node examples/demo.mjs
   ```

   ```text
   request 1: 200 Hello!
   request 2: 200 Hello!
   request 3: 200 Hello!
   request 4: 429 Spending cap reached for project "demo" (monthly cap). This request could cost up to $0.0027; $0.0016 is left.
   request 5: 429 Spending cap reached for project "demo" (monthly cap). This request could cost up to $0.0027; $0.0016 is left.
   request 6: 429 Spending cap reached for project "demo" (monthly cap). This request could cost up to $0.0027; $0.0016 is left.

   # LLM cost report 2026-W50

   2026-12-07 to 2026-12-13 (UTC). Total spent: **$0.0084** on 3 requests. Sent to the local model: 0 (estimated saving $0.0000). Blocked by a cap: 3.

   ## Projects

   | Project | Spent this week | Month to date (2026-12) | Monthly cap | Cap used | Requests | Local | Blocked | Rejected |
   |---|---:|---:|---:|---:|---:|---:|---:|---:|
   | demo | $0.0084 | $0.0084 | $0.0100 | 84% | 3 | 0 | 3 | 0 |

   ## Models

   | Model | Route | Requests | Input tokens | Output tokens | Cost |
   |---|---|---:|---:|---:|---:|
   | demo-model | upstream | 3 | 600 | 900 | $0.0084 |

   ## Notes

   - Costs use the prices in your config file. 0 request(s) had no final usage from the provider (for example a cut stream, or a request still running when the proxy stopped) and were counted at their worst-case cost.
   - The saving is what the local requests would have cost at the paid model's price, using the local model's token counts.
   ```

   Each request costs $0.0028. After three requests, $0.0016 is left, which is less than the worst case of the next request, so the proxy answers 429 and sends nothing upstream.

3. Copy the example config and check it. Edit the prices and caps first (see [Configuration](#configuration)).

   ```bash
   cp examples/llm-cost-guard.example.json llm-cost-guard.json
   node bin/llm-cost-guard.mjs check-config
   ```

   ```text
   OK: 2 project(s), 2 price(s), listening on 127.0.0.1:8787
   ```

   The two projects in the example config are passthrough projects: each app sends its own key, so the proxy needs no keys of its own (see [Keys: passthrough or token](#keys-passthrough-or-token)).

4. Start the proxy.

   ```bash
   node bin/llm-cost-guard.mjs start
   ```

   ```text
   llm-cost-guard listening on http://127.0.0.1:8787
     website: OpenAI base URL http://127.0.0.1:8787/p/website/v1, Anthropic base URL http://127.0.0.1:8787/p/website
     experiments: OpenAI base URL http://127.0.0.1:8787/p/experiments/v1, Anthropic base URL http://127.0.0.1:8787/p/experiments
   ```

   `npm start -- --config llm-cost-guard.json` does the same. To stop, see [Stopping the proxy](#stopping-the-proxy).

## Usage

### Point your app at the proxy

Change only the base URL. Each project has its own path: `/p/<project>`.

OpenAI SDK (JavaScript). Requests go to `/p/website/v1/chat/completions`:

```js
import OpenAI from "openai";

const openai = new OpenAI({
  baseURL: "http://127.0.0.1:8787/p/website/v1",
  apiKey: process.env.OPENAI_API_KEY, // or the project token in token mode
});
```

OpenAI SDK (Python):

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/p/website/v1")
```

Anthropic SDK (JavaScript). Requests go to `/p/website/v1/messages`:

```js
import Anthropic from "@anthropic-ai/sdk";

const anthropic = new Anthropic({
  baseURL: "http://127.0.0.1:8787/p/website",
  apiKey: process.env.ANTHROPIC_API_KEY, // or the project token in token mode
});
```

With curl:

```bash
curl -s -i http://127.0.0.1:8787/p/website/v1/chat/completions \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -d '{"model":"gpt-4o-mini","max_tokens":100,"messages":[{"role":"user","content":"Say hi"}]}'

curl -s -i http://127.0.0.1:8787/p/website/v1/messages \
  -H "x-api-key: $ANTHROPIC_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "content-type: application/json" \
  -d '{"model":"claude-haiku-4-5","max_tokens":100,"messages":[{"role":"user","content":"Say hi"}]}'
```

The proxy handles only these paths:

| Method and path | What it does |
|---|---|
| `POST /p/<project>/v1/chat/completions` | Forwards to `upstreams.openai.baseUrl` + `/chat/completions`, with and without streaming. |
| `POST /p/<project>/v1/messages` | Forwards to `upstreams.anthropic.baseUrl` + `/v1/messages`, with and without streaming. |
| `ANY /ollama/<path>` | The shared Ollama machine (see [Share one Ollama machine](#share-one-ollama-machine)). |
| `GET /healthz` | Answers `ok`. |
| `GET /status` | Spend per project as JSON, only to requests from this machine. |

Any other path, and any project name that is not in the config, returns 404. So nothing reaches a paid API without being metered.

### Which route answered

Every proxied answer has an `x-cost-guard-route` response header:

| Value | Meaning |
|---|---|
| `upstream` | The paid API answered. |
| `local` | The local Ollama model answered. Cost $0. |
| `fallback` | The request was easy, but the local model failed, so the paid API answered. |

To keep one request away from the local model, send the request header `x-cost-guard-route: upstream`.

Below is the output of the first curl command above, from a test run where Ollama and the paid API were replaced by small test servers on the same machine. The request is short, has a small `max_tokens`, and its model is in the project's routing list, so the local model answered:

```text
HTTP/1.1 200 OK
content-type: application/json
date: Fri, 11 Dec 2026 03:00:53 GMT
x-cost-guard-route: local
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked

{"id":"chatcmpl-local","object":"chat.completion","model":"llama3.2","choices":[{"index":0,"message":{"role":"assistant","content":"Hi from the fake local model"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":9}}
```

### When a cap blocks a request

The proxy answers 429 in the provider's own error format. It adds `x-should-retry: false`, so the official SDKs do not retry, and `x-cost-guard-blocked` with the cap that was hit. This request asked for up to 5,000,000 output tokens against a daily cap of $2:

```text
HTTP/1.1 429 Too Many Requests
content-type: application/json
content-length: 193
x-should-retry: false
x-cost-guard-blocked: daily cap
Date: Fri, 11 Dec 2026 03:00:53 GMT
Connection: keep-alive
Keep-Alive: timeout=5

{"error":{"message":"Spending cap reached for project \"website\" (daily cap). This request could cost up to $3.0000; $1.9999 is left.","type":"insufficient_quota","code":"insufficient_quota"}}
```

For Anthropic requests, the error type is `rate_limit_error`.

### Errors from the proxy

| Status | When |
|---|---|
| 400 | Bad JSON, no `model`, a model with no price, or a request the proxy cannot price (see [Requests the proxy refuses](#requests-the-proxy-refuses)). |
| 401 | Wrong project token, wrong member token, or no key in a passthrough project. |
| 403 | A passthrough project or `/status` reached from another machine or through a reverse proxy, or an Ollama endpoint that is not shared. |
| 404 | Unknown path or project. |
| 413 | The request body is larger than `defaults.maxBodyBytes`. |
| 429 | A cap would be passed. Has `x-should-retry: false`. |
| 502 | The upstream is not configured, could not be reached, or did not answer, or the local model failed with `fallback` off. When the paid API could not be reached or did not answer, the 502 has `x-should-retry: false`. |
| 503 | More than `defaults.maxConcurrentRequests` requests at once, the shared Ollama queue is full, or the proxy is stopping. |
| 504 | A shared Ollama request waited in the queue longer than `ollamaShare.requestTimeoutMs`. |

When the paid API cannot be reached at all, the request costs nothing:

```text
HTTP/1.1 502 Bad Gateway
content-type: application/json
content-length: 97
x-should-retry: false
Date: Fri, 11 Dec 2026 03:01:15 GMT
Connection: keep-alive
Keep-Alive: timeout=5

{"error":{"message":"Could not reach the openai upstream","type":"api_error","code":"api_error"}}
```

### See the spend now

```bash
curl -s http://127.0.0.1:8787/status
```

```json
{"projects":{"website":{"monthSpentUsd":0.00015075,"monthCapUsd":20,"daySpentUsd":0.00015075,"dayCapUsd":2,"reservedUsd":0,"remainingUsd":1.99984925}},"ollama":{"running":0,"waiting":0}}
```

`reservedUsd` is money held for requests that are still running. `remainingUsd` is what is left before the tighter of the two caps.

The proxy also prints one line per request (`--quiet` turns this off). Model names are cleaned of control characters before they are printed:

```text
2026-12-11T03:00:53.042Z website local gpt-4o-mini 200 $0.0000
2026-12-11T03:00:53.105Z website upstream gpt-4o-mini 200 $0.000007
2026-12-11T03:00:53.154Z website upstream claude-haiku-4-5 200 $0.000057
2026-12-11T03:00:53.200Z website upstream gpt-4o-mini 200 $0.000003
2026-12-11T03:00:53.244Z website - gpt-unknown 400 $0.0000 [no price for model]
2026-12-11T03:00:53.295Z website - gpt-4o-mini 429 $0.0000 [daily cap]
2026-12-11T03:00:53.335Z website - claude-haiku-4-5 400 $0.0000 [external input]
```

### Stopping the proxy

Press Ctrl+C (or send SIGTERM). The proxy stops taking new requests (they get 503) and waits up to `defaults.shutdownGraceMs` (30 seconds) for running requests to finish. Requests still running after that are stopped and charged at their worst-case cost. Press Ctrl+C a second time to stop at once; requests that were still running then count at their worst-case cost on the next start.

## Configuration

The config is one JSON file. By default the proxy reads `llm-cost-guard.json` in the current folder. Use `--config FILE` for another file. Relative paths in the file (`dataDir`, `reportDir`) are relative to the folder of the config file. See [examples/llm-cost-guard.example.json](examples/llm-cost-guard.example.json) for a full example.

```json
{
  "listen": { "host": "127.0.0.1", "port": 8787 },
  "dataDir": "./llm-cost-guard-data",
  "upstreams": {
    "openai": { "baseUrl": "https://api.openai.com/v1", "apiKeyEnv": "OPENAI_API_KEY" },
    "anthropic": { "baseUrl": "https://api.anthropic.com", "apiKeyEnv": "ANTHROPIC_API_KEY" },
    "ollama": { "baseUrl": "http://127.0.0.1:11434" }
  },
  "prices": {
    "gpt-4o-mini": { "input": 0.15, "output": 0.6, "cachedInput": 0.075 },
    "claude-haiku-4-5*": { "input": 1, "output": 5, "cachedInput": 0.1, "cacheWrite": 1.25, "cacheWrite1h": 2, "mediaTokens": 1568 }
  },
  "projects": {
    "website": { "monthlyUsd": 20, "dailyUsd": 2 }
  }
}
```

### All fields

| Field | Default | What it does |
|---|---|---|
| `listen.host` | `"127.0.0.1"` | Address to listen on. Any address other than loopback needs a token for every project. |
| `listen.port` | `8787` | Port to listen on. |
| `dataDir` | `"./llm-cost-guard-data"` | Folder for the ledger (one file per UTC month, `ledger-YYYY-MM.jsonl`) and the lock file. A `ledger.jsonl` from version 0.1.0 is still read. |
| `reportDir` | `<dataDir>/reports` | Folder for the weekly reports. |
| `upstreams.openai.baseUrl` | none | OpenAI-compatible API, including `/v1`, for example `https://api.openai.com/v1`. Without it, `/v1/chat/completions` requests get 502. |
| `upstreams.openai.apiKeyEnv` | none | Name of the environment variable with the OpenAI key. Used only by token projects. |
| `upstreams.openai.outputLimitField` | `"max_completion_tokens"` | Field that carries the output limit. OpenAI reads both fields. Use `"max_tokens"` for a server that knows only `max_tokens`, or `"both"` to send both. |
| `upstreams.anthropic.baseUrl` | none | Anthropic API without `/v1`, for example `https://api.anthropic.com`. Without it, `/v1/messages` requests get 502. |
| `upstreams.anthropic.apiKeyEnv` | none | Name of the environment variable with the Anthropic key. Used only by token projects. |
| `upstreams.ollama.baseUrl` | none | Ollama, for example `http://127.0.0.1:11434`. Needed for `routing` and `ollamaShare`. |
| `prices.<model>.input` | required | USD per million input tokens. |
| `prices.<model>.output` | required | USD per million output tokens. |
| `prices.<model>.cachedInput` | same as `input` | USD per million cached input tokens. |
| `prices.<model>.cacheWrite` | 2 × `input` | USD per million cache-write tokens (Anthropic, 5-minute cache). |
| `prices.<model>.cacheWrite1h` | 2 × `input` | USD per million cache-write tokens (Anthropic, 1-hour cache). |
| `prices.<model>.mediaTokens` | `defaults.mediaTokens` | Tokens counted for each image (and each PDF page image) for this model. See [Image and PDF allowances](#image-and-pdf-allowances). |
| `defaults.maxOutputTokens` | `4096` | Output limit added to requests that do not set one. |
| `defaults.mediaTokens` | `48200` | Tokens counted for each image (and each PDF page image) in the worst case. See [Image and PDF allowances](#image-and-pdf-allowances). |
| `defaults.pdfPageTextTokens` | `3000` | Tokens counted for the text of each page of a base64 PDF. |
| `defaults.externalInputTokens` | none (refuse) | Tokens counted for each external input. Without it, requests with external inputs get 400. See [Requests the proxy refuses](#requests-the-proxy-refuses). |
| `defaults.maxBodyBytes` | `20971520` (20 MiB) | Largest request body. Larger requests get 413. |
| `defaults.upstreamTimeoutMs` | `600000` (10 minutes) | An upstream connection with no data for this long is closed. |
| `defaults.requestTimeoutMs` | `120000` (2 minutes) | Time to receive a client's request. Streamed answers are not cut by it. |
| `defaults.maxConcurrentRequests` | `256` | Requests handled at once. More get 503. |
| `defaults.shutdownGraceMs` | `30000` (30 seconds) | How long Ctrl+C waits for running requests. |
| `projects.<name>.monthlyUsd` | required | Monthly cap in USD (UTC calendar month). |
| `projects.<name>.dailyUsd` | none | Daily cap in USD (UTC day). |
| `projects.<name>.auth` | `"passthrough"` | `"passthrough"` or `{ "tokenSha256": "..." }`. |
| `projects.<name>.routing` | none (off) | Send easy requests to Ollama. See [Route easy requests to a local model](#route-easy-requests-to-a-local-model). |
| `projects.<name>.routing.localModel` | required | Ollama model name, for example `"llama3.2"`. |
| `projects.<name>.routing.models` | `[]` (any model) | Requested models that may go local. Exact names or `prefix*`. |
| `projects.<name>.routing.maxInputTokens` | `1000` | Largest input (estimated at 4 characters per token) that may go local. |
| `projects.<name>.routing.maxOutputTokens` | `1024` | Largest requested output limit that may go local. |
| `projects.<name>.routing.fallback` | `true` | Use the paid API when the local model fails. With `false`, the client gets 502. |
| `ollamaShare.members.<name>.tokenSha256` | required | SHA-256 of the member's token. |
| `ollamaShare.maxConcurrent` | `1` | Queued requests that run on Ollama at the same time. |
| `ollamaShare.maxQueue` | `64` | Requests that may wait in total. |
| `ollamaShare.memberMaxRunning` | `maxConcurrent` | Requests one member may run at the same time. |
| `ollamaShare.memberMaxWaiting` | half of `maxQueue`, from 1 to 8 | Requests one member may have waiting. |
| `ollamaShare.requestTimeoutMs` | `600000` (10 minutes) | Longest time for one shared request, waiting included. |
| `ollamaShare.maxPredict` | `4096` | Highest output limit for shared requests. |
| `ollamaShare.maxCtx` | `32768` | Highest context size (`num_ctx`) for shared requests. |

Unknown keys are an error, at every level. For example, `"dailyUSD"` in a project gives `projects.website.dailyUSD: unknown key (did you mean "dailyUsd"?)`, so a typing mistake cannot remove a cap.

Model names in `prices` are exact names or a prefix ending in `*`. An exact name wins; otherwise the longest matching prefix wins. Project and member names use `a-z`, `0-9`, `-` and `_` (up to 64 characters).

`check-config` reports the first problem it finds, by field name. For example, with the example config and `listen.host` set to `0.0.0.0`:

```text
error: listen.host is 0.0.0.0, which other machines can reach. Projects without a token: website, experiments. Give every project auth.tokenSha256, or listen on 127.0.0.1.
```

### Keys: passthrough or token

Each project uses one of two modes.

**Passthrough** (the default). The app sends its own provider key, as `Authorization: Bearer ...` or `x-api-key: ...`, exactly as it would to the provider. The proxy forwards the key and does not store it. A passthrough project only accepts requests from this machine: requests from another address, or requests that came through a reverse proxy, get 403.

**Token.** The app sends a project token instead of a real key. The proxy checks the token against a SHA-256 hash in the config and uses the real key from the environment variable named in `upstreams.<provider>.apiKeyEnv`. The real key never leaves the proxy machine. To revoke a token, put a new hash in the config and restart the proxy.

Make a token:

```bash
node bin/llm-cost-guard.mjs new-token
```

```text
token:       lcg_-H3nY7e-PPcb9SywVxWiJ_8iUQ--e-T8
tokenSha256: 1a36561b866e355e5a294deb642665630899ecbadc6e8864b529f7cc0829ed5c
Give the token to the person who uses it. Put only tokenSha256 in the config file.
```

This is example output. Every run prints a new random token. Put the hash in the config:

```json
"projects": {
  "website": { "monthlyUsd": 20, "auth": { "tokenSha256": "1a36561b866e355e5a294deb642665630899ecbadc6e8864b529f7cc0829ed5c" } }
}
```

If you already have a token, `hash-token` reads it from standard input and prints its hash:

```bash
node bin/llm-cost-guard.mjs hash-token < token.txt
```

When the config has token projects, `check-config` and `start` warn about each key variable that is not set:

```text
OK: 2 project(s), 2 price(s), listening on 127.0.0.1:8787
warning: environment variable OPENAI_API_KEY is not set (needed by token projects)
warning: environment variable ANTHROPIC_API_KEY is not set (needed by token projects)
```

Set the keys in the environment of the proxy, then start it:

```bash
export OPENAI_API_KEY=...       # PowerShell: $env:OPENAI_API_KEY = "..."
export ANTHROPIC_API_KEY=...
node bin/llm-cost-guard.mjs start
```

### Using it from other machines

By default the proxy listens on `127.0.0.1`, so only this machine can use it. If you set `listen.host` to another address, such as `0.0.0.0`, every project must use a token. Otherwise the proxy refuses to start.

The proxy speaks plain HTTP. For use over a network, keep `listen.host` at `127.0.0.1`, run a reverse proxy such as Caddy or nginx on the same machine to add HTTPS, and give every project that other machines use a token. A request that carries a `Forwarded`, `X-Forwarded-For` or `X-Real-IP` header counts as remote, so:

- token projects and shared Ollama members work through the reverse proxy;
- passthrough projects answer 403;
- `/status` answers 403. Read it on the proxy machine itself.

While `listen.host` is a loopback address, the proxy also refuses (403) any request whose `Host` header is not `localhost`, `127.x.x.x` or `[::1]`. This stops a web page from reaching the proxy through DNS rebinding. A reverse proxy on the same machine must send one of these names, for example `reverse_proxy 127.0.0.1:8787 { header_up Host localhost }` in Caddy or `proxy_set_header Host localhost;` in nginx.

A minimal Caddy site:

```text
llm.example.com {
    reverse_proxy 127.0.0.1:8787 {
        header_up Host localhost
    }
}
```

With nginx, turn off response buffering (`proxy_buffering off;`) so streamed answers are not held back.

A passthrough request that came through a reverse proxy:

```text
HTTP/1.1 403 Forbidden
content-type: application/json
content-length: 178
Date: Fri, 11 Dec 2026 03:00:53 GMT
Connection: keep-alive
Keep-Alive: timeout=5

{"error":{"message":"This project has no token, so it only accepts requests from this machine (not through a reverse proxy)","type":"permission_error","code":"permission_error"}}
```

## How the cap works

1. **Checks.** The proxy looks up the model in `prices`, and refuses (400) the requests it cannot price (see below).
2. **Output limit.** If the request has no output limit, the proxy adds `defaults.maxOutputTokens` (`max_completion_tokens` for OpenAI, or the field set in `upstreams.openai.outputLimitField`; `max_tokens` for Anthropic). If an OpenAI request sends both `max_tokens` and `max_completion_tokens`, the larger one is used. A limit that is not a whole number above 0 gets 400. This makes the worst case real.
3. **Worst case.** The proxy computes the most the request can cost:
   - Input: the size of the request in UTF-8 bytes, plus a small fixed overhead. Every byte counts, except the pixels of an image part: the base64 `source.data` of an Anthropic image, or the `data:` URL of an OpenAI `image_url` or `input_image`, in a message, in `system`, or in a `tool_result`. Each such image part counts `mediaTokens` instead. An object with `"type": "image"` anywhere else, such as tool arguments, tool schemas or `response_format`, is plain text to the model and counts by its size. A base64 PDF counts its size plus, for each page, `mediaTokens` for the page image and `defaults.pdfPageTextTokens` for the page text. Tools add 4096 tokens. Each allowed external input adds `defaults.externalInputTokens`. A byte-level tokenizer never makes more tokens than bytes, so this is an upper bound for normal text.
   - Input price: the highest input price that can apply. For Anthropic, that includes both cache-write prices.
   - Output: the output limit times the output price. With OpenAI `n`, the output limit is multiplied by `n`, because every choice is billed.
4. **Reservation.** If spent + reserved + worst case would pass the monthly or the daily cap, the proxy answers 429 and sends nothing. If not, it reserves the worst case. The check and the reservation are one step, so many requests at once cannot all slip under the cap.
5. **Ledger line before sending.** The proxy writes a `reserve` line with the worst case to the ledger, and flushes it to disk, before the request goes out.
6. **Settle.** When the answer ends, the reservation is replaced by the real cost from the provider's `usage`, and a `request` line with the same `rid` is written. For OpenAI streams, the proxy asks for usage (`stream_options.include_usage`) and hides that extra chunk from clients that did not ask for it. For Anthropic, it reads `message_start` and the last `message_delta`, and prices 1-hour cache writes (`usage.cache_creation`) at `cacheWrite1h`. If the answer names a different model that also has a price, the higher of the two costs is charged, and the ledger records it as `answeredModel`.

### Requests the proxy refuses

These get 400 before anything is sent, and the report counts them as "Rejected":

- **A model with no price.** Its cost cannot be capped.
- **Fields that pick a different price.** An OpenAI `service_tier` other than `auto`, `default` or `flex` (for example `priority`), a `models` or `route` field, Anthropic fast mode (`speed` other than `"standard"`) and US-only inference (`inference_geo` other than `"global"`, which costs 1.1 times the standard prices), and OpenAI audio output (`modalities` with `"audio"`, or an `audio` field), which has its own token prices.
- **An output limit that is not a whole number above 0**, such as `"max_tokens": 1.5`.
- **External inputs**, unless `defaults.externalInputTokens` is set. These make the provider add content that the proxy cannot see or measure:
  - Anthropic documents by URL or file ID, container uploads, `mcp_servers`, `container`, and provider-side tools such as web search, web fetch and code execution (any tool type other than `custom`, `bash_*`, `text_editor_*`, `computer_*` and `memory_*`);
  - OpenAI files by ID or URL, and `web_search_options`;
  - a base64 PDF whose page count the proxy cannot read (for example when the page objects are in compressed object streams).

  If you set `defaults.externalInputTokens`, each such item counts that many input tokens in the worst case. Choose a number that covers your largest documents and search results.

```text
HTTP/1.1 400 Bad Request
content-type: application/json
content-length: 259
Date: Fri, 11 Dec 2026 03:00:53 GMT
Connection: keep-alive
Keep-Alive: timeout=5

{"type":"error","error":{"type":"invalid_request_error","message":"Refused: this request makes the provider add content of a size the proxy cannot see (provider tool web_search_20250305). Set defaults.externalInputTokens to allow it with a fixed allowance."}}
```

### What is charged when things go wrong

| What happened | Charged |
|---|---|
| The answer ended normally | The real cost from `usage`. |
| The upstream answered with an error status (not 2xx) | $0. Providers do not bill failed requests. |
| No connection to the upstream could be made | $0. 502 with `x-should-retry: false`. |
| The connection was made, then reset, or it was idle for `defaults.upstreamTimeoutMs` | The worst case, marked `estimated`. 502 with `x-should-retry: false`, because the provider may have run the request. |
| A stream was cut (network error, provider error event, or the client left) | The worst case, or the usage seen so far if that is higher. Marked `estimated`. |
| The client left before the answer started | The worst case, marked `estimated`. The request may already be running at the provider. |
| The proxy was killed or crashed during the request | The worst case, from the `reserve` line, on the next start. Marked `estimated`, with reason "not settled (proxy stopped)". |

Other things that keep the cap correct:

- **A restart does not reset the caps.** On start, the proxy reads the ledger and counts what was already spent this month and this day, including unsettled reservations. Every ledger line is flushed to disk, and a last line cut by a crash is repaired on start.
- **One proxy per data folder.** A lock file in `dataDir` stops a second proxy from using the same ledger, because the two would not see each other's spending. The running proxy refreshes the lock every 30 seconds. A lock that was not refreshed for 2 minutes is stale and is taken over, even if its process ID now belongs to another program.
- **No reused connections.** Each upstream request uses a new connection, so a connection that died while idle can never be mistaken for a request the provider received. Compressed answers (gzip, deflate, br) are decoded so usage can be read.

### Limits of the cap

Be clear about what the bound covers:

- It assumes the provider's tokenizer makes at most one token per byte of text. This is true for the byte-level tokenizers of the major providers.
- It is only as good as your `prices`. If a price in the config is lower than the real price, real spending can pass the cap.
- Each image counts `mediaTokens` tokens. The default is chosen from the providers' documents (see below); check the numbers for your models.
- Each PDF page counts `mediaTokens` plus `defaults.pdfPageTextTokens`. The page text is an allowance, not a strict bound: a page with very dense text can use more. Raise `defaults.pdfPageTextTokens` if you send such documents.
- If you allow external inputs, each one counts `defaults.externalInputTokens`. A larger document or search result can cost more than that.
- Provider-side extras are not modeled. For example: per-use fees for server tools such as web search, long-context premium prices, and other per-request fees.

### Image and PDF allowances

The default `mediaTokens` of 48,200 covers the largest per-image cost of the models in the example config, from the providers' documents (checked on 2026-12-11):

- OpenAI `gpt-4o-mini` at high detail: 2,833 base tokens plus 5,667 tokens per 512-pixel tile. An image is scaled to fit 2048 × 2048 and then to 768 pixels on its short side, so the largest case is 768 × 2048 pixels, 8 tiles: 2,833 + 8 × 5,667 = 48,169 tokens.
- Anthropic: at most 1,568 visual tokens per image on the standard resolution tier (for example Claude Haiku 4.5), and at most 4,784 on the high-resolution tier (Claude 4.7 and later models).

So the default is high for Claude models. Set `mediaTokens` on a price entry to the documented maximum of that model, as the example config does for `claude-haiku-4-5*` (1,568). Other OpenAI models count images by 32-pixel patches times a model multiplier, and at `detail: "original"` an image can use far more tokens; check your model's numbers on the provider's vision guide.

For a base64 PDF, providers send both the text and an image of each page to the model. Anthropic documents 1,500 to 3,000 text tokens for a typical page and at most 1,568 tokens for each page image. The proxy counts the pages (`/Type /Page` objects and the page tree `/Count`), and adds `mediaTokens` + `defaults.pdfPageTextTokens` per page.
- The proxy's numbers are an estimate from `usage`. Your provider's invoice is the final word.

## Route easy requests to a local model

Add `routing` to a project to send easy requests to Ollama. A request is easy when all of these are true:

- Its model is in `routing.models` (or the list is empty).
- It has no tools or functions, no images, audio, files or documents, and no external inputs.
- It asks for one choice (OpenAI `n` is 1 or not set).
- It does not ask for a JSON schema (OpenAI) or extended thinking (Anthropic).
- It sets an output limit, and the limit is at most `routing.maxOutputTokens`. Requests without an output limit always go to the paid API.
- Its input is at most `routing.maxInputTokens` (estimated at 4 characters per token).

Easy requests go to Ollama's OpenAI-compatible (`/v1/chat/completions`) or Anthropic-compatible (`/v1/messages`) endpoint, with `model` replaced by `routing.localModel`. Only the `accept`, `anthropic-version` and `content-type` headers go with them: no key, no OpenAI organization or project, no `anthropic-beta`. Local requests cost $0. The report shows what they would have cost at the paid model's price.

If Ollama cannot be reached, answers with an error, or its queue is full, the request falls back to the paid API, still under the cap. The answer then has `x-cost-guard-route: fallback`.

Routed requests wait in the same fair queue as the members of the shared Ollama machine, so they take turns on one Ollama. Without `ollamaShare`, the queue runs one local request at a time, with up to 64 waiting and up to 8 per project.

```json
"website": {
  "monthlyUsd": 20,
  "routing": {
    "localModel": "llama3.2",
    "models": ["gpt-4o-mini", "claude-haiku-4-5*"],
    "maxInputTokens": 1000,
    "maxOutputTokens": 1024
  }
}
```

## Share one Ollama machine

`ollamaShare` lets a team use one Ollama machine through the proxy. Each member has a token. Make one with `new-token` and put the hash in the config:

```json
"ollamaShare": {
  "members": {
    "alice": { "tokenSha256": "..." },
    "bob": { "tokenSha256": "..." }
  },
  "maxConcurrent": 1,
  "maxQueue": 64
}
```

Members use `http://<proxy-host>:8787/ollama` as their Ollama address and send their token as `Authorization: Bearer <token>`. For example, an OpenAI-compatible client uses `http://<proxy-host>:8787/ollama/v1` as its base URL.

Only these endpoints are shared:

| Kind | Endpoints |
|---|---|
| Queued (POST) | `/api/chat`, `/api/generate`, `/api/embed`, `/api/embeddings`, `/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/v1/messages` |
| Not queued (POST) | `/api/show` |
| Not queued (GET) | `/api/tags`, `/api/ps`, `/api/version`, `/v1/models`, `/v1/models/<name>` |

Everything else gets 403, including the admin endpoints that pull, push, create, copy or delete models:

```text
HTTP/1.1 403 Forbidden
content-type: application/json
content-length: 110
Date: Fri, 11 Dec 2026 03:01:17 GMT
Connection: keep-alive
Keep-Alive: timeout=5

{"error":{"message":"This Ollama endpoint is not shared","type":"permission_error","code":"permission_error"}}
```

Fair use:

- At most `maxConcurrent` queued requests run at once, and at most `memberMaxRunning` for one member. Waiting requests are served round-robin by member.
- One member may have at most `memberMaxWaiting` requests waiting, and all members together at most `maxQueue`. Beyond that, new requests get 503, and the report counts them as "turned away".
- The proxy limits what one request can ask for. On `/api/chat` and `/api/generate`, `options.num_predict` is capped at `maxPredict`, and "no limit" values (`-1`, `-2`) become `maxPredict`. On the `/v1` endpoints, the output limit (`max_tokens`) is capped at `maxPredict`. `options.num_ctx` is capped at `maxCtx`. `keep_alive` is removed, so no member can pin or unload models for everyone.
- One request may take at most `requestTimeoutMs`, waiting included. A request that waits too long gets 504. A request that runs too long is stopped: it gets 502 if no answer has started, and otherwise its answer is cut.

Shared Ollama requests are logged with their token counts and cost $0.

## Weekly report

While the proxy runs, it checks at start and then every hour. When an ISO week (Monday to Sunday, UTC) is over, it writes the report for that week to `reportDir`, for example `2026-W50.md`. It writes every finished week that has no report yet, from the week of the first ledger record up to last week, and at most the last 8 weeks. Each week is written once. It waits to write a week while a request that started in that week is still running. For older weeks, use the `report` command.

You can also print a report at any time:

```bash
node bin/llm-cost-guard.mjs report --week this
```

This report comes from the test run above. One request was still waiting for its answer when the proxy was killed, so it counts at its worst-case cost and appears in the note as having no final usage:

```text
# LLM cost report 2026-W50

2026-12-07 to 2026-12-13 (UTC). Total spent: **$0.0002** on 5 requests. Sent to the local model: 1 (estimated saving $0.000007). Blocked by a cap: 1. Rejected (no price, or a request the proxy cannot price): 2.

## Projects

| Project | Spent this week | Month to date (2026-12) | Monthly cap | Cap used | Requests | Local | Blocked | Rejected |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| website | $0.0002 | $0.0002 | $20.0000 | 0% | 5 | 1 | 1 | 2 |

## Models

| Model | Route | Requests | Input tokens | Output tokens | Cost |
|---|---|---:|---:|---:|---:|
| gpt-4o-mini | upstream | 3 | 24 | 11 | $0.000094 |
| claude-haiku-4-5 | upstream | 1 | 12 | 9 | $0.000057 |
| llama3.2 | local | 1 | 12 | 9 | $0.0000 |

## Notes

- Costs use the prices in your config file. 1 request(s) had no final usage from the provider (for example a cut stream, or a request still running when the proxy stopped) and were counted at their worst-case cost.
- The saving is what the local requests would have cost at the paid model's price, using the local model's token counts.
```

"Blocked" counts requests stopped by a cap. "Rejected" counts requests refused because the model has no price or the request cannot be priced. Names in the tables are escaped, so a model name cannot break the Markdown.

| Option | Default | What it does |
|---|---|---|
| `--week` | `last` | `last`, `this`, or an ISO week such as `2026-W50`. |
| `--json` | off | JSON for scripts. Money is in USD (`spentUsd`, `costUsd`, and so on). |
| `--out FILE` | screen | Write the report to a file. |
| `--config FILE` | `llm-cost-guard.json` | The report reads the ledger in that config's `dataDir`. |

## Commands

```bash
node bin/llm-cost-guard.mjs --help
```

```text
llm-cost-guard: local proxy with spending caps for LLM APIs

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
```

## Privacy and security

- **Keys and tokens are never stored or logged.** They go only into the headers of the upstream request. They are not written to the ledger, the console, the reports or error messages. Config errors name the field, never a secret value.
- **The ledger has counts, not content.** Each line has the time, the request ID (`rid`), project or member, provider, model, route, status, token counts, cost, the `estimated` flag, a short reason and the duration. Prompts and answers are never written.
- **The local model gets no account details.** Requests routed to Ollama carry no key and no organization, project or beta headers.
- **`/status` answers only this machine.** Requests from other addresses, or through a reverse proxy, get 403.
- **No HTTPS inside.** See [Using it from other machines](#using-it-from-other-machines).
- Report security problems as described in [SECURITY.md](SECURITY.md).

## FAQ

### Does it proxy other endpoints, such as /v1/responses or embeddings?

No. Version 0.1.0 handles only OpenAI-compatible Chat Completions and Anthropic Messages. Other paths under `/p/` return 404, so nothing reaches a paid API without being metered. Embeddings work through the shared Ollama route, which is free and not capped.

### Why was my request refused with 400?

Read the error message. The usual causes are a model that is missing from `prices`, a field that can change the price (such as `service_tier: "priority"`), or an external input such as a web search tool or a document by URL. See [Requests the proxy refuses](#requests-the-proxy-refuses).

### Can several proxies share one budget?

No. Each proxy keeps its caps in memory and in its own ledger, and a lock file stops two proxies from using the same `dataDir`. Run one proxy per budget, and point all apps at it.

### Where do the prices come from?

From your config file only. There is no built-in price table, because prices change. Check your provider's pricing page and update `prices` when prices change. A model that is not in `prices` is rejected.

### Does it work with other OpenAI-compatible providers?

Yes, if the provider has a Chat Completions endpoint and returns `usage`. Set `upstreams.openai.baseUrl` to its base URL, and add its models to `prices`. One proxy has one OpenAI-compatible upstream.

### What happens when the month or day changes?

Caps use UTC. A new month or day starts from $0. A request is charged to the day and month in which it started.

### How do I run the tests?

```bash
npm test
```

The tests use fake upstream servers on your machine and never call a real API.

## Contributing

Bug reports and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you start. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

MIT. See [LICENSE](LICENSE).

Made by [malik7mb7](https://malik7mb7.com/en/).
