# Checklist: medium tier (full)

Includes every low-tier item. Each item names the finding `category` to use.

## Low-tier items
- [ ] No secret, token, key or connection string appears. → `secret-like`
- [ ] No real-looking personal data (names, emails, NI numbers, phone numbers, postcodes, vehicle regs, card/bank numbers). → `live-data-like`
- [ ] Docs and comments match what the code now does. → `style-rule`

## Correctness
- [ ] Values that can be `null`/`undefined` are checked before use. → `null-handling`
- [ ] Errors are caught where they can be handled, not swallowed, and not leaked to users. → `error-handling`
- [ ] No `any`, unchecked casts or `@ts-ignore` without a reason. → `type-any`
- [ ] Public function, API or schema shapes are unchanged, or every caller is updated. → `api-contract`

## Tests
- [ ] Every changed behaviour has a test. → `missing-test`
- [ ] Tests assert outcomes, cover the edge cases the code handles, and do not depend on timing. → `weak-test` / `flaky-timing`

## Security and dependencies
- [ ] Input that reaches SQL, shell, HTML or file paths is escaped or parameterised. → `injection`
- [ ] New dependencies are needed, maintained and pinned by the lockfile. → `dep-risk`

## Performance
- [ ] No unbounded loops, N+1 queries or work repeated per item that could be done once. → `perf-regression`

## UI (only if the diff touches UI)
- [ ] Controls have accessible names and labels. → `a11y-label`
- [ ] Text and controls meet contrast rules. → `a11y-contrast`
