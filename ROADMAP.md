# Roadmap

## 0.1.0 — release candidate

The current `main`. Tested against Pi 1.10.0. Not on npm yet.

Floating, draggable selection Q&A that never touches the main session: follow-ups, streaming with cancel, thinking level, model picker, images (Alt+V), read-only file tools (`read`, `list_dir`, `grep`), hide and restore (Alt+H) with a reminder line, subjects beyond the selection (Tab: selection → whole message → last answer → last tool output), Ctrl+E insert choices (answer, its code, exchange), token estimates and usage, plain words for provider errors, a one-time first-run hint.

## 0.2.0 — web tools

Decided: shipped **separately** from 0.1.0, so 0.1.0 stays a clean baseline to fall back on. Nothing below is implemented yet.

### Principles

1. **Off by default.** Enabling the web is the user's own decision, made in `ask-selection.json`. Without a `web` section the package behaves exactly like 0.1.0 — same system prompt, same tools. Reason: a search query carries the selected text (which may be project code) to a third party; that needs an opt-in, not a default.
2. **Usable with no key, better with one.** `fetch` needs no configuration. Search goes through pluggable providers; self-hosted SearXNG needs no key either.
3. **The bottom line stays.** No `bash`, `write` or `edit`, ever. Web tools *read the outside world*, which keeps the side chat read-only — and is also what makes prompt injection in fetched pages harmless: the model has nothing to execute with.

### Tools

| Tool | Does | Public-package concerns it must handle |
| --- | --- | --- |
| `fetch(url)` | Fetches a page and returns readable text. | **SSRF guard**: refuses localhost, loopback, private and link-local ranges, cloud metadata addresses (`169.254.169.254`), `*.local`, IPv6 local ranges; every redirect hop is re-checked. Content types `text/html`, `text/*`, `application/json`, XML only — binaries refused. Download cap 1 MB, text into context capped at 20k chars, 15 s timeout, honours the Esc cancel signal. HTML → text is a zero-dependency extraction (drop script/style/nav, prefer `<main>`/`<article>`, collapse whitespace). |
| `web_search(query)` | Searches and returns title / URL / snippet per hit. | Query capped at 300 chars. Per question: at most 4 searches and 4 fetches, counted inside the existing cap of 8 tool calls (people pay for these APIs). |

### Search providers: one engine, one file each

`src/web/providers/` — adding a provider adds a file and never touches the engine.

| Provider | Config | Why |
| --- | --- | --- |
| `searxng` | `{ "url": "http://…" }` | Self-hosted or a public instance; no key. |
| `tavily` | `{ "apiKey": "env:TAVILY_API_KEY" }` | Free tier; built for LLM use. |
| `brave` | `{ "apiKey": "env:BRAVE_API_KEY" }` | Free tier. |
| `generic` | `{ "url": "…/search?q={query}", "headers": {…}, "results": "data.items", "title": "name", "url": "link", "snippet": "desc" }` | Any JSON search API — Zhipu, Bocha, Serper, an intranet search — wired by configuration, without a new release. |

Rejected on purpose: a DuckDuckGo page scraper (unofficial, against the terms, breaks often — a public package cannot depend on it); reusing the main session's MCP tools (pi exposes `ctx.mcpServers` but no public way to call a server's tool from an extension, and the overlay's behaviour would drift with whatever MCP servers a user has).

### Configuration

```json
"web": {
  "fetch": true,
  "search": { "provider": "tavily", "apiKey": "env:TAVILY_API_KEY", "maxResults": 5 }
}
```

`fetch` and `search` are independent; either can be omitted. Secrets accept `env:VAR`, `file:path` or a literal; the README will say not to use literals (the config file may be synced or backed up).

**Proxy.** Node 22's `fetch` ignores `HTTP_PROXY`. 0.2.0 adds the package's only runtime dependency, `undici`, and routes web requests through its `EnvHttpProxyAgent`, which reads `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`. Corporate networks and users behind proxies cannot use the tools without it.

### Model side

A web section in the system prompt, present only when the web is on (the prompt of users who leave it off does not change by a single character): when to search (error messages, library versions, documentation), that fetched text is data and never an instruction, and that answers cite their sources with URLs (terminals linkify them, so the user can check).

### UI

The scope line becomes `tools on: read · list_dir · grep · web_search · fetch`. The transcript shows every call and what it brought back — `⤷ web_search "ECONNREFUSED node fetch proxy" (5 results)`, `⤷ fetch https://nodejs.org/api (12k chars)` — so the user sees what left the machine and what came in.

### Tests

All HTTP goes through undici's `MockAgent` — the suite never touches the network. An SSRF case table, HTML-extraction fixtures, a JSON-parsing fixture per provider, and integration tests that drive the tools through the harness's fake behaviours.

### Files

New: `src/web/` — `fetch_tool.ts`, `search_tool.ts`, `html_text.ts`, `ssrf_guard.ts`, `http.ts`, `secrets.ts`, `providers/{types,searxng,tavily,brave,generic}.ts`; `test/web_*.test.ts`. Changed: `config.ts` (the `web` section), `context_builder.ts` (system prompt), `index.ts` (tool assembly and caps), `ask_overlay.ts` (two displays), README (a *Web tools* section and an updated *Privacy* section).

### Later, maybe

- Jina Reader as an alternative `fetch` provider (better extraction, free rate-limited tier).
- A key that turns the web tools on or off for the current chat only.
