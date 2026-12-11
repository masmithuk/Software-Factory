# Software Factory

A safe, cost-aware agentic software factory built on Claude Code.

Agents plan, build, review and fix; a deterministic orchestrator owns the gate; humans approve plans and risks, and stay accountable for every change. No live data, ever.

- Design: [docs/design.md](docs/design.md)
- Decisions: [docs/decisions/](docs/decisions/)

Status: design agreed, v1 not yet built.

## Install (Claude Code)

```
/plugin install factory-core --marketplace masmithuk/software-factory
```

Enterprise add-on (requires factory-core):

```
/plugin install factory-enterprise --marketplace masmithuk/software-factory
```

## Develop

```
npm ci
npm run check   # lint, typecheck, test, validate plugin manifests
```
