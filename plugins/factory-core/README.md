# factory-core (Lite)

Core skills, subagents and hooks. See [design §3](../../docs/design.md#3-editions).

- `skills/` — plan, review, fix, classify, provenance, explain, curate (tickets #9–#17)
- `agents/` — reviewer, fixer, classifier, curator subagents
- `hooks/` — live-data guard (#5, [`hooks/data-guard/`](hooks/data-guard/)), secrets / protected paths / git safety / tests-must-run (#6) and the cost cap before every `Task`/`Agent` dispatch (#116, fails closed) ([`hooks/core-safety/`](hooks/core-safety/)), usage recorder (#52, [`hooks/usage-recorder/`](hooks/usage-recorder/): appends each finished run's token usage to `.factory/usage.jsonl`; fails open).
  Hook code ships as committed compiled `dist/` ([ADR 0012](../../docs/decisions/0012-hooks-ship-compiled-js.md)); protected paths and tier: [ADR 0011](../../docs/decisions/0011-interim-tier-and-protected-paths.md); sandbox preflight (SessionStart) and why the hooks are a first line only: [ADR 0014](../../docs/decisions/0014-sandbox-and-ci-enforce-never-paths.md)

## Install

```
/plugin install factory-core --marketplace masmithuk/software-factory
```
