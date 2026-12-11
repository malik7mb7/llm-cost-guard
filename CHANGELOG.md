# Changelog

All notable changes to llm-cost-guard are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.1] - 2026-12-11

### Fixed

- The input bound no longer drops the fields of objects whose `type` is an image type. Only the payload of a real image part (a base64 `source.data`, or a `data:` URL in `image_url` or `input_image`) in a message, `system` or a `tool_result` is left out of the byte count; text under such an object, and any image-typed object in tool arguments, tool schemas or `response_format`, counts by its size.
- A base64 PDF now counts, for each page, one page image (`mediaTokens`) and `defaults.pdfPageTextTokens` (new, default 3000) of page text. A base64 PDF whose page count cannot be read is treated as an external input.
- Anthropic `speed` other than `"standard"`, `inference_geo` other than `"global"`, and OpenAI audio output (`modalities` with `"audio"`, or `audio`) are refused (400), because they change the price.
- `defaults.mediaTokens` defaults to 48,200, the largest documented per-image cost of the models in the example config (gpt-4o-mini at high detail). A price entry can set its own `mediaTokens`; the example config sets 1,568 for Claude Haiku 4.5.
- Unknown config keys are refused at every level, with the nearest valid name.
- While the proxy listens on a loopback address, a request whose `Host` header is not `localhost`, `127.x.x.x` or `[::1]` gets 403 (DNS rebinding).
- The ledger is written to one file per UTC month (`ledger-YYYY-MM.jsonl`), and start-up and reports read only the months they need. A `ledger.jsonl` from 0.1.0 is still read. On stop, the lock file is removed only while it still belongs to this proxy.
- An output limit that is not a whole number above 0 gets 400. The new `upstreams.openai.outputLimitField` sends the limit in `max_tokens` (or both fields) for servers that do not read `max_completion_tokens`.

### Changed

- CI also runs on macOS. `scripts/readme-check.mjs` and `docs/RELEASE-CHECKLIST.md` are the repo-starter v0.1.1 versions.

## [0.1.0] - 2026-12-11

### Added

- Local proxy for OpenAI-compatible Chat Completions and Anthropic Messages, with and without streaming.
- Hard spending cap per project: monthly and optional daily, in UTC. The proxy reserves the worst-case cost before it forwards a request, then charges the real cost from the provider's `usage`, including Anthropic 1-hour cache writes (`cacheWrite1h`).
- Refusal (400) of requests the proxy cannot price: models with no price, OpenAI `service_tier` values with their own prices, `models` and `route` fields, and external inputs (documents or files by URL or ID, MCP servers, containers, provider-side tools such as web search) unless `defaults.externalInputTokens` is set.
- Crash-safe accounting: a fsynced `reserve` line before each paid request, unsettled reservations counted at their worst-case cost on the next start, and a graceful stop that waits up to `defaults.shutdownGraceMs`.
- Clear charging rules for failures: no connection costs $0; a connection that is reset or times out (`defaults.upstreamTimeoutMs`) is charged at worst case. Both answer 502 with `x-should-retry: false`.
- Two key modes per project: passthrough (the app sends its own key, accepted only from this machine) and token (the proxy checks a SHA-256 hash and uses a key from an environment variable). Requests through a reverse proxy count as remote.
- Routing of easy requests to a local Ollama model, with fallback to the paid API. No account headers are sent to the local model.
- Shared Ollama machine: a token per member, a fair round-robin queue with per-member limits, caps on output and context size, `keep_alive` removed, a time limit per request, and admin endpoints blocked.
- Limits on the proxy itself: `defaults.maxConcurrentRequests` and `defaults.requestTimeoutMs`.
- Append-only ledger with counts only, replayed on start, with a lock (refreshed every 30 seconds, stale after 2 minutes) so only one proxy uses it.
- Weekly Markdown report with Blocked and Rejected columns, written automatically for every missing finished week (up to 8) and by the `report` command (`--json` for scripts).
- Commands: `start`, `check-config`, `report`, `new-token` and `hash-token`.
- `examples/demo.mjs`, which shows the cap at work with no API key.
