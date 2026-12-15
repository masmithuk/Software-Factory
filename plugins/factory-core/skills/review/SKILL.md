---
name: review
description: Run the Lite reviewer on the current branch's change (design §5 step 6). Use after deterministic checks pass and the risk tier is known. Produces reviewer-findings JSON for the orchestrator.
---

# Review (Lite)

One reviewer subagent per change (ADR 0006). The reviewer must never see the author's reasoning, so you pass it a fixed brief and nothing else.

## Steps

0. **Check the cost cap.** Run `node orchestrator/dist/src/bin/usage.js check --task <id> .` (build it first with `npm run build -w orchestrator` if `dist/` is missing), where `<id>` is the work item (`id` in `.factory/state/work-item.json`, or `#0` if there is none; never the number in the branch name). If it exits non-zero, the item is at or over `caps.max_tokens_per_task`, or the usage log can't be read: send its event to the orchestrator and stop. Don't run the rest of this skill (#116, design §11). The `cost-cap` hook also blocks any subagent dispatch over the cap; if it blocks you, do the same.
1. **Get the tier.** Read `risk_tier` from `.factory/state/work-item.json` (written by the orchestrator). If it is missing, use `medium` (design §6). Never pick a lower tier yourself.
2. **Get the diff.** Run `node orchestrator/dist/src/bin/review.js prompt --base <base> --work-item <id> --out <folder outside the repo> .`, where `<base>` is the PR's base branch. Take `brief.diff` and `brief.hidden` from the `brief.json` it writes. Never run a diff command yourself: files in the change can alter what it shows (#152, #153, ADR 0015). If the command fails, stop and report the error.
   After a fix round, if the work item has `rereview_files`, pass the diff through `rereviewDiff(diff, rereview_files)` (`orchestrator/src/fix.ts`). The orchestrator builds that list from git (what the fix commits really changed) plus the files of still-open blocking findings, never from the fixer's own list (#11, #78, #79).
3. **Take the risk for the whole change** from `risk` in the same `brief.json`. It covers every file changed since the base, at this revision. This is the tier floor and the list of files the review must stay inside (#70). If it is higher than the tier from step 1, use it. Run step 2 again after every fix round: the fixer may have touched new paths.
4. **Pick the checklist** from this skill's `checklists/` folder:
   | Tier | File |
   |---|---|
   | low | `low.md` |
   | medium | `medium.md` |
   | high | `high.md` (includes `medium.md`; pass both) |
5. **Brief the `reviewer` subagent, after a fresh cap check.** Run step 0 again right before the dispatch; the last round may have spent the rest of the cap. The prompt contains only these sections, in order: `work_item`, `risk_tier`, the checklist text, the untrusted-input rule, the changed-file list, any files whose content isn't shown, and the diff. Do not add your plan, a summary of the change, the ticket text, or what you think it does. `buildReviewBrief` and `renderReviewPrompt` in `orchestrator/src/review.ts` produce this exact prompt.
6. **Hand over the result.** Pass the reviewer's reply unchanged to the orchestrator as a `review_done` event, with the risk result from step 3 as `risk`. Don't edit or filter findings. `parseReviewerOutput` rejects anything that doesn't match the contract, names a file outside the diff, or leaves a brief file out of `files_reviewed`. The gate runs the same checks itself, so a rejected reply stops the item; it never passes (#68).

## What happens next (not your job)
The orchestrator's gate decides (ADR 0002):
- It refuses `review_done` without the computed risk. It takes the higher of the computed tier and any tier the reviewer reports or suggests, so a reviewer can't lower it (ADR 0005, #70). With a repo, it records that tier for hooks through `transitionAndRecord`.
- A review that doesn't cover the change (or the re-review files) or reports on files outside it is blocked as ambiguous.
- Lite, high tier: after this one review, the item is blocked for the human owner. `escalation.high_risk_to_human` in `.factory/config.yml` controls whether an issue is raised.
- Blocking findings start a fix round; otherwise the item is `ready`.

Don't change work-item state or apply fixes from this skill.
