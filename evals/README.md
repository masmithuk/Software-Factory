# Evals

Measures the factory against the v1 targets in [design §14](../docs/design.md#14-v1-definition-of-done) on `demo-app/`.

| File | What it is |
|---|---|
| `seeded-bugs.json` | 14 seeded bugs across 14 fingerprint categories. Each one is a small edit to demo-app, with the category and the layer expected to catch it. B01–B03 are the repeated issue: `null-handling` in `demo-app`, three times. Also `controls`: clean edits that nothing should block. |
| `recordings/reviewer/` | One recorded reviewer reply per review bug and control (`<id>.json`). Replayed by the default run; refreshed by every live run. Synthetic: written to the contract, not captured from real data. |
| `data-samples.json` | 41 planted data samples that the live-data guard must block, and 7 controls it must let through. Samples D24 onwards are case, spacing and embedding variants (CSV, JSON, URL) of the same kinds (#84). |
| `src/samples.ts` | Seeded generators for the planted values. |
| `src/runner.ts` | The eval runner. |

## Nothing real-looking is committed

The planted values are synthetic but shaped like real data: valid NI and NHS numbers, Luhn-valid cards, IBANs and so on. They are generated at run time from a fixed seed and only ever exist in temp folders. The same applies to the bug that hard-codes a secret and the bug that hard-codes an email: `seeded-bugs.json` holds placeholders (`{{SAMPLE:email}}`, `{{FAKE_SECRET}}`). A test checks that the committed files trip neither guard.

demo-app itself stays bug-free. Each bug is applied to a fresh temp copy.

## Running

```sh
npm test -w evals              # free and fast, also runs in CI: guard block rate, bug file validity, recorded replies
npm ci --prefix demo-app       # once, before the full run
npm run eval -w evals          # full run, also in CI: checks + replayed reviewer (about 1 minute, no tokens)
EVAL_LIVE=1 npm run eval -w evals   # the model reviewer instead of the recordings; refreshes them (spends tokens)
npm run eval:release -w evals  # live run plus the release gate; .github/workflows/release.yml runs it before tagging a release
```

The full run prints a summary and writes `evals/results/latest.json` (gitignored). It fails if:
- the clean demo-app isn't green;
- any bug that `checks` is expected to catch gets through;
- the guard misses any planted sample or blocks a control (target: 100%);
- the repeated issue doesn't reach the `prevention` threshold;
- the catch rate is under 80%;
- any control gets a blocking or major finding, or fails a check;
- a checks bug is not caught by every check in its `expected_checks`.

`eval:release` (`EVAL_LIVE=1 EVAL_RELEASE=1`) also fails unless the run was live and the model reviewed every review bug. The release workflow (started by hand from main) creates the vX.Y.Z tag on the evaluated commit, and the GitHub release with the report attached, only after it passes. No tag exists for a failed run (#118).

### Layers

- **checks** (free): demo-app's type check and unit tests, via the orchestrator's checks stage, plus the factory's write hooks (data guard, secret guard) on the text the bug adds.
- **review**: by default the recorded replies in `recordings/reviewer/`, pushed through the real prompt, parse and judge path. With `EVAL_LIVE=1`, the Lite reviewer (`plugins/factory-core/agents/reviewer.md`, medium checklist), run through `claude -p` with read-only tools. It uses whatever login is present. `EVAL_MODEL` overrides the model, which otherwise comes from config (`sonnet`). A bug counts as caught only if a non-info finding uses the bug's category (or one in its `review_categories`) within 5 lines of a changed line. `bugs.review` also reports the loose rate (any non-info finding on a changed file) and the category-match rate, for comparison.

`by_layer` counts each bug under its expected layer, but only as caught if that layer actually caught it. `by_catcher` gives caught/seeded for each check and the reviewer, plus catches nobody expected.
