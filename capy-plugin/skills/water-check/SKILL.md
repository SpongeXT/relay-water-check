---
name: water-check
description: Measure a model relay's prompt-cache lifetime (TTL), audit token billing for inflated multipliers, and fingerprint whether the relay actually serves the claimed model, using the water-check MCP tools.
---

# Relay Water Check

Use the `water-check` MCP server (tools are prefixed `water-check__`) to test a model relay that exposes an OpenAI-compatible, OpenAI Responses, or Anthropic Messages endpoint. Every probe sends real billable requests, so confirm the target with the person before running a check.

## Tools

- `water_check_ttl` — cache lifetime. Each time point uses an independent random prefix (warm → wait → probe); the points run in parallel, so the total wait is the largest point. Defaults: points `60,300,900`, payload 12,000 chars, baseline on, renewal off. It waits in real time (about 15 minutes by default), so pass shorter `points` such as `[10,30]` for a quick check.
- `water_check_audit` — billing water. Compares reported input/output/cache token counts against physical bounds, checks `max_tokens` and hidden reasoning, detects cache double-charging, and converts `claimedMultiplier` into an effective multiplier. Pass `referenceBaseUrl` + `referenceModel` (+ `referenceApiKeyEnv`) to compare against an official channel of the same model.
- `water_check_fingerprint` — model fingerprint. Checks the response `model` / `id` envelope across probes, the model's identity self-report, and tokenizer counts against an optional reference channel. Tokenizer calibration sends several samples (default 3, `tokenizerSamples`), subtracts a short baseline probe to cancel relay-injected system prompt overhead, and compares the median ratio. Verdicts: `match`, `suspicious`, `mismatch`, `inconclusive`.

## Configuration

The server reads `WATER_CHECK_API_KEY` and `WATER_CHECK_BASE_URL` from its environment (set them under the MCP server's Variables in Settings → MCP & plugins, or pass `baseUrl` / `apiKeyEnv` per call). For keyless endpoints such as local Ollama, pass `noAuth: true` instead of an API key. The model defaults to `WATER_CHECK_MODEL`; when the person asks about the model this thread is using, pass the current thread's model id as `model` automatically — it is the id in the system context line `It runs on <provider/model>`. Do not ask the person to type it. Each tool call can also override `protocol` (`openai-completions` | `openai-responses` | `anthropic-messages`). API keys are never echoed in tool output.

## Current model

The plugin cannot read Capy's own model endpoint or API key, so it cannot fingerprint a model Capy hosts. It can only probe a relay the person configures. When the person asks which model this thread uses, answer from the thread's model metadata (the system context line `It runs on <provider/model>`); when UI plugins are enabled for the organization, the plugin's UI panel shows the same declared model.

## How to report results

Return the tool's text report to the person, then summarize the verdict in one or two sentences: for TTL the bracket or lower bound, for audit the verdict (`clean` / `suspect` / `inflated` / `inconclusive`) and effective multiplier, for fingerprint the verdict and the strongest finding. Mention that results are measurements affected by upstream load, routing, and cache nodes, not a service guarantee.
