<!-- @fileoverview Explains how to compare App Atlas releases against hand-read apps. -->
# App Atlas corpus

These answer sheets record what the code does at pinned revisions. The scorecard
compares them with the built CLI, with AI turned off and without installing or
running the target apps.

```sh
npm ci
npm run build
npm run corpus
npm run corpus -- --only kitchen-order-tracker
npm run --silent corpus -- --json
npm run corpus -- --gate
```

The two release gates require **zero false reds** and **zero false greens**.
The default run reports disagreements and exits successfully if it could score
every requested app. Add `--gate` to make a disagreement fail the run. Analysis
errors return a nonzero exit in either mode. A passing gate can still have missed
doors or unknown verdicts, so read those columns too.

Pinned Git data goes under `~/.cache/app-atlas-corpus`. Set
`APP_ATLAS_CORPUS_CACHE` to use a different location outside this checkout. Each
run analyzes a disposable checkout. For local projects, set
`APP_ATLAS_PRIVATE_CORPUS` to a folder outside the repo containing
`manifest.json` and `answers/`. Paths in that manifest are relative to its
folder or absolute. The harness analyzes private working files in a disposable
copy outside the repo and leaves Git metadata, dependency folders and previous
Atlas output behind. The scorecard includes private labels and paths when
requested. Treat that output as private.

To add a repo, pin the full commit SHA in `manifest.json`, set a package scope
for a monorepo sheet that covers one package, and write `answers/<id>.json` using the
[answer-sheet schema](SCHEMA.md). Follow each handler and its middleware before
grading it. Record mode-dependent behavior in the sheet. Use
`complete: false` for a larger sample or when a deployment-dependent door has
no defensible grade. Include risky doors in the sample and explain the limits.
