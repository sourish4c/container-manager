## What changed

<!-- One or two sentences. Link the issue it closes, if any. -->

## How it was tested

<!--
The commands you ran with their counts, for example:
cd api && npx tsc -p tsconfig.json --noEmit && npx vitest run   (409 passing)
cd web && npx tsc --noEmit && npm run build
-->

## Verified by hand

<!--
What you exercised in a browser or against a real host or cluster, and what you could not verify.
"The tests pass" is not a hand check.
-->

## Notes for the reviewer

<!-- Deviations, alternatives rejected, screenshots of a visual change in both themes. -->

- [ ] No new dependency
- [ ] Existing API response shapes are unchanged (fields and parameters only added)
- [ ] A new endpoint or rule has a test, including the refusal
- [ ] Admin actions log an audit event; session-only routes are listed in `api/src/tokens.ts`
- [ ] No secret, host name or address in code, tests, docs or screenshots
- [ ] Commits are signed off (`git commit -s`)
