# Synthetic fixer fixture (#11)

All data here is made up. Source files end in `.txt` so they are not type-checked or linted. `fix.test.ts` builds a throwaway git repo from `repo/`:

1. `basket.ts` with an unchecked optional (`basket.before.ts.txt`).
2. The stored fix (`basket.fixed.ts.txt`). Its SHA replaces `@stored-fix` in the store.
3. A later fix that was reverted. Its SHA replaces `@reverted-fix`, so the lookup must skip it.
4. A feature branch adding `checkout.ts` (same bug), `labels.ts` (unlabelled icon button) and `format.ts` (clean).

The store also has an a11y-label group in `demo-app` whose prevention (#90) was reopened by a later
occurrence, so its fix is skipped and the `admin-app` fix is offered as a hint instead.
