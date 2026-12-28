# Expo HAS CHANGED

Read the exact versioned docs at https://docs.expo.dev/versions/v57.0.0/ before writing any code.

# Regression-first development

Follow `docs/TESTING.md` for every behavior change and bug fix.

For a bug fix, the required order is:

1. Add the smallest regression test that reproduces the reported behavior.
2. Run that focused test and confirm it fails for the expected reason.
3. Implement the smallest fix that addresses the identified cause.
4. Run the focused test, related tests, and then the full test suite.
5. Run TypeScript, lint, `git diff --check`, and Web production export when the change can affect the app or Web build.

Do not delete, skip, or weaken a valid test just to make a change pass. If the test's assumption is wrong, correct the test and record why before changing production code.

# Phase3 development process

Use [docs/PHASE3_DEVELOPMENT_PLAYBOOK.md](docs/PHASE3_DEVELOPMENT_PLAYBOOK.md) for the asset inventory, scope, independent review, evidence and release gates. Do not mix the production release lineage with main; confirm the approved base before branching.

- Reuse existing regression tests. For changes affecting persistence, sync, data versions, Routine or history, run the standard data-protection suite and its isolated emulator suite in addition to the existing applicable checks in `docs/TESTING.md`.
- Keep the isolated emulator safeguards. Never substitute a live project, weaken protection, or use production data for these tests.
- Record the fixed SHA, test outcomes (including skips), and unverified areas. An independent reviewer must assess the candidate before approval; self-review alone is insufficient. Re-review changes after approval.
- Stop at the approved scope and usage reserve; do not deploy, merge into the formal release, or close an issue without the applicable separate approvals and evidence. The playbook does not grant production access.
