---
name: atlas
description: Run an App Atlas launch check when the user asks to check the app, asks if it is safe to launch, asks for an atlas check, or wants to see what the last code change added or fixed.
---

<!-- @fileoverview Guides an agent through an App Atlas check, approval, and verification. -->

1. From the app's repository, run `npx @app-atlas/cli check --json --fail-on never`. Capture the output for yourself. Read the report's `headline` and find each ID in `lookAtThis` among `questions[].items`. If the repository has several app reports, keep each finding with its app.
2. If `lookAtThis` is empty or short, also look at the `couldnt-tell` items in `questions[].items`. Pick the one or two that matter most (a door that writes data or calls a paid service before one that only reads), and give each with its receipt and what you'd check to settle it. If a question's status is `no-verdict`, give its `answer`: App Atlas couldn't read how the app takes requests, so silence there means nothing.
3. Give the headline and those items in plain words. Give each item's receipt as file and line. Add a short code excerpt only when it contains no secret. Say “couldn't tell” when the tool couldn't tell. Keep it short. Never claim the app is safe or repeat a secret value.
4. Ask which items the user wants fixed. Fix only approved items. Follow the item's `fixPrompt`, or fetch it with `npx @app-atlas/cli check --prompt <id>` in that app. Re-run the check and verify each approved problem is gone. Call out anything still present or now marked “couldn't tell.”

For a “couldn't tell” about a check such as `requireUser`, read the actual helper and its call. If it refuses before the work happens (throws, returns 401 or 403, or redirects to sign-in), propose adding its name with `intend --guard <name>`. If a door appears open on purpose, ask the user whether it is; don't decide it for them. If they say yes, propose `intend "<door>" --reason "<why it needs to be public>"`. Use `intend --public "<pattern>"` only for a group of addresses that should all be public. Recording intent is not a fix: when you report back, say which items were fixed in code and which were marked intended, separately. A door that calls a paid service and is open on purpose still needs a limit the app enforces; say so.

If the user, or your reading of the code, says an answer is wrong (a door reported open that does refuse callers, or one reported checked that doesn't), show the user what `npx @app-atlas/cli check --wrong <n>` drafts and let them decide whether to file it. Never open or submit the issue for them.

Get the user's OK before any write to `atlas.json`. Use `npx @app-atlas/cli intend` with the approved arguments in the affected app. Re-run the check and report how the analyzer classified the entry, including any warning that it matched nothing.

Run `npx @app-atlas/cli check --tables` to see who can read, add, change or delete rows. To approve reading, say who the rules currently allow and ask if that audience is intended. With the owner's OK, run `npx @app-atlas/cli intend --table <name> --reason "<why>"`. It writes an entry such as `"tables": { "menu": { "read": "signed-in", "reason": "Members can see the menu" } }`. Use `"anyone"` for public reads. A `"signed-in"` approval raises the read again if a later change lets anyone in. Table approvals cover reading only. An older string entry still works and gets a suggestion to include the current audience.

A key that reaches the browser on purpose is approved one key at a time. With the owner's OK, run `npx @app-atlas/cli intend "<item id>" --reason "<why>"`. It writes an entry that names the door and the key, such as `"secrets": { "GET /rotate#PARTNER_SECRET": "<why>" }`. If the same door sends two keys, each needs its own approval, and a different key on that door is raised again. Never write the key's value anywhere, including the reason.

When asked what the last change did, or at the end of a coding task, run `npx @app-atlas/cli check --since <base> --fail-on never` against the Git ref from before the work. Report what was added, what was fixed, and new things App Atlas couldn't tell. Say so if you cannot establish a baseline.
