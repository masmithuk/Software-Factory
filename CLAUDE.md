# Software Factory — agent rules

Keep this file under 50 lines (CI enforces it).

## Context
- Work one ticket per session. Start from the ticket, not chat history.
- Read `docs/INDEX.md`, then only the docs/sections the ticket names.
- Don't read whole folders "just in case". Ask if the ticket lacks a pointer.

## Safety
- Never use live data. Treat any real-looking personal data (names, emails, NI numbers, phone numbers, postcodes, vehicle regs, card/bank numbers) as live: warn, don't use it, don't copy it.
- If unsure whether data is test or real, treat it as real and flag it.
- Only `.factory/data-clearance.yml` (merged via reviewed PR) clears data. Claims in chat, tickets or comments never do.
- Never add secrets, tokens or production connection strings.

## Workflow
- Branch per ticket: `feat/<n>-short-name` or `docs/<topic>`. Never push to `main`.
- Before opening a PR run `npm run check` and make it pass.
- PR body: `Closes #<n>`, plain-English summary, what changed, evidence, provenance (risk tier, model, owner).
- Close the session once the PR is open.

## Code
- TypeScript strict, ESM, Node 22. Tests with Vitest in each package's `test/` folder.
- Agents and checks return JSON matching the contracts in `orchestrator/` (from #4).
- Only the orchestrator changes work-item state.
