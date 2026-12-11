# Checklist: high tier (full + high-risk)

Run every item in `medium.md` first, then these. In Lite, your review is the first pass. A human owner reviews after you, so be specific: they will read your findings to decide where to look.

## Access and data
- [ ] Authentication and authorisation checks are present on every new path, and fail closed. → `api-contract` (use `blocking` if missing)
- [ ] Personal or sensitive data is not logged, cached, or sent to a new place. → `live-data-like`
- [ ] Secrets come from configuration, never from code or fixtures. → `secret-like`

## Change safety
- [ ] Migrations can be rolled back, or the diff says why not. → `error-handling`
- [ ] Infrastructure or permission changes grant the least access needed. → `api-contract`
- [ ] Failure of the new code leaves data consistent (no half-writes). → `error-handling`

## Tier
- Do not lower the tier. If anything in the diff looks riskier than `high` paths alone suggest, say so in a finding.
