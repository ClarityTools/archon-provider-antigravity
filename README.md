# archon-provider-antigravity

Google Antigravity (Gemini) provider plugin for [Archon](https://archon.diy) (`PROVIDER_PLUGIN_PROTOCOL = 8`, Archon `>=0.20.2`).

## Scope & Auth
- **Gemini models only:** Rejects non-Gemini model IDs before spend and filters `listModels` to `gemini-*`.
- **Personal Gemini Max / Google AI Ultra OAuth:** Reuses cached `agy` CLI login (`oauth-personal`) natively with zero API key needed (and also accepts `GEMINI_API_KEY` if delivered via Archon credentials).
- **Phase 1 (Option A — Implemented):** Pure `agy acp --stdio` child-per-turn transport with:
  - Full token reporting (`input`, `output`, `cacheRead`, `cacheWrite`, `total`), `stopReason`, and `resolvedModel`
  - Session resume (`session/resume` with `resumed: false` fallback reporting)
  - Mid-turn steering (`turnMessages` with `TURN_MESSAGE_REFUSED_WARNING_CODE`)
  - Ephemeral per-turn loopback HTTP MCP bridge (`127.0.0.1:0` + 256-bit Bearer token) for Archon `nativeTools`
  - Effort control (`low`/`medium`/`high`/`xhigh`/`max`) and `--sandbox`
  - Best-effort `structuredOutput` (`same-session` correction)
  - Process-group cancellation cleanup (`SIGTERM` → 1500ms → `SIGKILL`)
- **Phase 2 (Option B — Next):** Hybrid routing of `outputFormat` turns to `agy -p --output-format stream-json --json-schema` for grammar-enforced structured output and `num_turns`.

## Install

```bash
archon plugin add ClarityTools/archon-provider-antigravity@v0.3.0
```

Install checks the release's `checksums.txt`, starts the binary once and records its descriptor. Restart a running
`archon serve` afterwards. A workflow then names it with `provider: antigravity`. The binary needs the `agy` CLI signed
in on the same machine, or `GEMINI_API_KEY`.

Model listing in Settings answers for the install's own connection. For a single user's connection it answers
`unsupported`: `agy` falls back to its cached login, so it cannot prove a listing comes from the user's key alone.

## Update

```bash
archon plugin update ClarityTools/archon-provider-antigravity
```

Without a tag it moves to the newest release; add `@vX.Y.Z` for a given one. Restart a running `archon serve` afterwards.

To publish an update: set the same version in `package.json` and `PLUGIN_VERSION` (`src/descriptor.ts`), raise
`compatibility.archon` in `archon-plugin.json` if it needs a newer Archon, commit to `main`, then tag `vX.Y.Z` and
send the tag to GitHub. The release workflow refuses a tag that differs from the code's version, then builds the four
binaries and `checksums.txt`.

## Development

```bash
bun install
bun run typecheck
bun test
bun run build
```

Cross-compile release binaries:
```bash
bun run build:linux-x64
bun run build:linux-arm64
bun run build:darwin-arm64
bun run build:darwin-x64
```

## License

MIT. See [LICENSE](LICENSE).
