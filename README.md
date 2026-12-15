# Software Factory

A safe, cost-aware agentic software factory built on Claude Code.

Agents plan, build, review and fix; a deterministic orchestrator owns the gate; humans approve plans and risks, and stay accountable for every change. No live data, ever.

**Want to use it?** Start with [Getting started](docs/guide/getting-started.md), then:

- [Using the factory](docs/guide/using-the-factory.md): the everyday flow, from ticket to merge
- [Configuration](docs/guide/configuration.md): every setting
- [Operations](docs/guide/operations.md): costs, common errors, releasing
- [Safety](docs/guide/safety.md): the rules that never bend, on one page

**Want to work on it?**

- Design: [docs/design.md](docs/design.md)
- Decisions: [docs/decisions/](docs/decisions/)

Status: v1 in progress. See [open v1 tickets](https://github.com/masmithuk/software-factory/issues?q=is%3Aopen+label%3Av1).

## How it works

```mermaid
flowchart LR
    T([Ticket]) --> I{Has acceptance<br/>criteria?}
    I -- no --> R0([Returned to author])
    I -- yes --> P[Plan]
    P -->|high risk:<br/>human approves plan| B[Build]
    B --> C[Deterministic checks<br/>lint · types · tests · build<br/>secret scan · audit · a11y]
    C -- fail --> F
    C -- pass --> RT[Risk tier<br/>low · medium · high]
    RT --> RV[Reviewer agent]
    RV -- findings --> F[Fixer agent<br/>known-fix lookup first]
    F -->|revision| C
    RV -- clean --> G{Gate<br/>orchestrator}
    G -- ready --> H([Human merges<br/>+ signs off high risk])
    G -- "cap hit · ambiguous ·<br/>data guard · high risk" --> E([factory:blocked issue<br/>human decides])

    subgraph Guards["Always on (hooks)"]
        DG[Live-data guard]
        SG[Secrets · protected paths<br/>git safety · tests must run]
    end
    Guards -. block unsafe actions .-> B
    Guards -. block unsafe actions .-> F

    subgraph Learn["Knowledge loop"]
        FP[(Fingerprints)] --> RC[Recurrence<br/>thresholds]
        RC --> PV[Prevention ladder<br/>note → skill → check → hook → design]
        KN[(knowledge/)]
    end
    RV -. failures .-> FP
    C -. failures .-> FP
    PV -. human-approved PR .-> KN
    KN -. loaded on demand .-> P
    FP -. known fixes .-> F

    H --> PR[(Provenance record<br/>usage log · weekly digest)]
```

**In one line:** agents do the work, a deterministic orchestrator decides when work moves on, always-on hooks stop unsafe actions (above all, any live data), humans approve plans and high-risk changes and stay accountable for every merge, and every failure is fingerprinted so the same issue gets cheaper to prevent next time.

| Part | Where | What it does |
|---|---|---|
| Orchestrator | [`orchestrator/`](orchestrator/) | State machine, gate, risk tiers, config, contracts, usage and cost caps, escalation |
| Core plugin (Lite) | [`plugins/factory-core/`](plugins/factory-core/) | Skills, reviewer/fixer/classifier/curator agents, safety hooks |
| Enterprise add-on | [`plugins/factory-enterprise/`](plugins/factory-enterprise/) | Only ever tightens Core: stricter hooks, org rules and knowledge |
| Templates | [`templates/`](templates/) | Files a repo adds to use the factory (`CLAUDE.md`, `.claude/settings.json`, `.factory/config.yml`, PR template, workflows) |
| Demo app + evals | [`demo-app/`](demo-app/), [`evals/`](evals/) | Synthetic GOV.UK-style app with seeded bugs; measures what the factory catches |

## Install (Claude Code)

```
/plugin install factory-core --marketplace masmithuk/software-factory
```

That gets the latest code, which is fine for a look around. To set up a repo, pin a release instead: see [Getting started](docs/guide/getting-started.md).

Enterprise add-on (requires factory-core):

```
/plugin install factory-enterprise --marketplace masmithuk/software-factory
```

## Develop

```
npm ci
npm run check   # lint, typecheck, test, validate plugin manifests
```
