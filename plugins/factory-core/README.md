# factory-core (Lite)

Core skills, subagents and hooks. See [design §3](../../docs/design.md#3-editions).

- `skills/` — plan, review, fix, classify, provenance, explain, curate (tickets #9–#17)
- `agents/` — reviewer, fixer, classifier, curator subagents
- `hooks/` — live-data guard (#5), secrets / protected paths / git safety / tests-must-run (#6).
  Source in `hooks/src/`, compiled `hooks/dist/` is committed ([ADR 0012](../../docs/decisions/0012-hooks-ship-compiled-js.md)).
  Tier and protected-path sources: [ADR 0011](../../docs/decisions/0011-interim-tier-and-protected-paths.md).

## Install

```
/plugin install factory-core --marketplace masmithuk/software-factory
```
