# Coding Agent Latency Benchmark & Stream-Gap Probe

Repeatable benchmark harness, Eye telemetry aggregator, and adapter-boundary stream-gap probe for Jaspers Terminal's built-in plugin builder (`build_plugin`).

- **Pinned baseline SHA:** `9aa202ae8274f4b7c52a5f6e846505494d9d9138`
- **Production behavior change:** None. All instrumentation wraps `fetch` at the adapter boundary or runs in isolated temporary folders (`os.tmpdir()`).

## Commands

Run from the repository root with Node 24:

```bash
# 1. Deterministic replay baseline across all three fixtures (10 runs each)
node --conditions=jaspers-source --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
  tests/coding-agent/bench.ts baseline --mode replay --runs 10 --out /tmp/baseline-replay.json

# 2. Adapter-boundary stream-gap & fault-replay matrix (33 cases across 3 wire adapters)
node --conditions=jaspers-source --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
  tests/coding-agent/bench.ts probe --mode replay --out /tmp/probe-replay.json

# 3. Live provider baseline (set the provider's API key env var, e.g. ANTHROPIC_API_KEY / OPENAI_API_KEY / OPENROUTER_API_KEY)
node --conditions=jaspers-source --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
  tests/coding-agent/bench.ts baseline --mode live --provider anthropic --runs 5 --out /tmp/baseline-anthropic.json

# 4. Live stream-gap probe across synthetic payload sizes (small 1-file -> grouped 4-file -> large 1-file)
node --conditions=jaspers-source --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
  tests/coding-agent/bench.ts probe --mode live --provider openrouter --out /tmp/probe-openrouter.json

# 5. Aggregate consented Eye telemetry (`events.jsonl` file or directory) without emitting payloads
node --conditions=jaspers-source --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
  tests/coding-agent/bench.ts eye --input /path/to/eye/sessions --out /tmp/eye-summary.json

# 6. Paired comparison of disabled-by-default experiment variants (baseline, grouped-writes, low-effort-writes, verified-handoff, combined)
node --conditions=jaspers-source --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
  tests/coding-agent/bench.ts compare --mode replay --api anthropic --runs 5 --out /tmp/compare-replay.json

# Live paired comparison (supports anthropic, openai, openrouter, google, jaspers, ollama, custom)
node --conditions=jaspers-source --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
  tests/coding-agent/bench.ts compare --mode live --provider anthropic --runs 5 --out /tmp/compare-anthropic.json
```

## Opt-In Experiment Flags (Disabled by Default)

- `JASPERS_BUILD_GROUPED_WRITES=1`: bounded grouped `write_file` calls (up to 4 files / 8 KiB, `plugin.tsx` last) for new plugins on verified streaming routes (`anthropic`, `openai-responses`).
- `JASPERS_BUILD_LOW_EFFORT_WRITES=1`: low reasoning effort on settled post-approval routine write rounds on cache-safe effort routes (`anthropic`, `openai-responses`).
- `JASPERS_BUILD_VERIFIED_HANDOFF=1`: structured verified build handoff without an extra prose report round on fresh, verified read-only builds.

## Fixtures

1. `known-api-feed-table`: Known local HTTP endpoint, 4-file feed + custom React table (`package.json`, `styles.css`, `SeriesTable.tsx`, `plugin.tsx`), real `esbuild` bundle + CSS, VM evaluation + view smoke render, and `run_source` row/field check.
2. `unknown-api-discovery`: Local JS-shell docs page (`/docs/rates`) triggering Markdown fallback (`/docs/rates.md`), followed by feed build and source verification.
3. `live-edit-repair`: Pre-installed live plugin receiving a broken edit that fails verification, followed by a repair `edit_file`, rebuild, and verified row schema check.

## Critical-Path Timing Rules

- All spans use monotonic `performance.now()`.
- Overlapping spans are merged via interval union so concurrent work is never double-counted.
- `activeMs` subtracts merged `approval_wait` (human wait) intervals from `wallMs`.
- Failed runs are reported separately and also scored at a common `deadlineMs` (`300_000` ms) so lower success rates cannot appear as latency improvements.
- Cohorts with fewer than 10 runs set `smallSampleWarning: true`, and unmeasured metrics are explicitly listed in `missingFields`.
