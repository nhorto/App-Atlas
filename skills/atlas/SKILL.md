---
name: atlas
description: Run an App Atlas launch check when the user asks to check the app, asks if it is safe to launch, asks for an atlas check, or wants to see what the last code change added or fixed.
---

<!-- @fileoverview Guides an agent through an App Atlas check, approval, and verification. -->

1. From the app's repository, run `npx @app-atlas/cli check --json --fail-on never`. Capture the output for yourself. Read the report's `headline` and find each ID in `lookAtThis` among `questions[].items`. If the repository has several app reports, keep each finding with its app.
2. Give the headline and those items in plain words. Give each item's receipt as file and line. Add a short code excerpt only when it contains no secret. Say “couldn't tell” when the tool couldn't tell. Keep it short. Never claim the app is safe or repeat a secret value.
3. Ask which items the user wants fixed. Fix only approved items. Follow the item's `fixPrompt`, or fetch it with `npx @app-atlas/cli check --prompt <id>` in that app. Re-run the check and verify each approved problem is gone. Call out anything still present or now marked “couldn't tell.”

For a “couldn't tell” about a check such as `requireUser`, read the actual helper and its call. If it refuses before the work happens (throws, returns 401 or 403, or redirects to sign-in), propose adding its name with `intend --guard <name>`. If a door appears open on purpose, propose `intend "<door>" --reason "<why it needs to be public>"`. Use `intend --public "<pattern>"` only for a group of addresses that should all be public.

Get the user's OK before any write to `atlas.json`. Use `npx @app-atlas/cli intend` with the approved arguments in the affected app. Re-run the check and report how the analyzer classified the entry, including any warning that it matched nothing.

When asked what the last change did, or at the end of a coding task, run `npx @app-atlas/cli check --since <base> --fail-on never` against the Git ref from before the work. Report what was added, what was fixed, and new things App Atlas couldn't tell. Say so if you cannot establish a baseline.
