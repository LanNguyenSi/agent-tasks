# Orchestrator-workflow kit: what is versioned here, and what deliberately is not

This repo versions the orchestrator-workflow kit's `.ai` layer only: the
run-file templates under `templates/` (exactly 7) and `manifest.json`.
That is what a fresh clone needs so `.ai/runs/` history stays readable
and a kit re-install can diff against a known state. Besides the kit
files, this directory also tracks seven repo-specific verification-set
manifests (see "Verification-set manifests" below); they are not part of
the kit.

The kit's ADAPTER layer (an `AGENTS.md` marker section, `CLAUDE.md`,
`.claude/` skills and agent definitions, plus `.agents/`/`.opencode/`
for other harnesses) is deliberately NOT versioned here, matching the
harness repo's precedent. It is per-machine tooling, materialized by
`npx orchestrator-workflow init`, and the corresponding `.gitignore`
block keeps a plain `init` run from leaving accidentally-commitable
files behind. Decision recorded in task c0c672f0.

Where the operating procedure lives:

- the `orchestrator-workflow` package
  (https://github.com/LanNguyenSi/agent-dx, `packages/orchestrator-workflow`),
  whose installer writes the full procedure into `AGENTS.md` on `init` -
  this is the pointer that resolves for any clone;
- operator-local: the pandora workspace root `AGENTS.md` (the collection
  directory this repo is usually cloned into on the operator's machines).

A standalone clone that wants the full procedure locally can run
`npx orchestrator-workflow init` at any time; the generated adapter
files stay untracked by design. CAUTION: `init` also rewrites the
TRACKED `manifest.json` (harnesses, models, installedAt, and hashes of
the adapter files it wrote) - do not commit those machine-specific
entries; discard the manifest diff unless you are deliberately
upgrading the kit.

CI guards the tracking invariant (`.github/workflows/kit-tracking.yml`,
deliberately its own workflow so ci.yml's `**.md` path filter cannot
skip it on template-only PRs): exactly 7 tracked templates (bump the
count there in the same PR when a kit upgrade changes the set),
`manifest.json` tracked, and no tracked kit file matching a gitignore
pattern. A blanket `.ai/` line would not untrack existing files, but it
would make `git add -A` silently skip newly shipped kit files, so the
tracked kit drifts out of sync with the installed one - that drift is
what the job catches.

## Verification-set manifests

The seven `verify-grounding-*.json` files in this directory are tracked
verification-set manifests for the external-grounding work. Each has
`version: 1`, a `repository` entry, a `preflight` entry (running
`preflight run . --json`) and an ordered list of `extras`. Most extras are
`agent-primitives verify -c <checks>` invocations (build, test typecheck,
focused backend tests, and in two sets prisma generate). Every manifest
also runs `okf-kit check docs/okf`, two run
`node scripts/grounding-receipt-contract.mjs check` (context-writers,
github), and one (runtime) runs a `docker compose ... config` check.

They are historical records of the checks those changes were accepted with.
They belong to the "verification sets" concept, which orchestrator-workflow
removes after 0.63.0: do not add new manifests, name the checks of a task in
its briefing instead. Neither CI nor any script in this repo reads the files,
and `kit-tracking.yml` does not count them.

| File | Adding commit |
| --- | --- |
| `verify-grounding-context-writers.json` | 960a675 (#519) |
| `verify-grounding-github.json` | 50d3f9b (#520) |
| `verify-grounding-task-mcp.json` | 32809db (#530) |
| `verify-grounding-migration.json` | d543c8f |
| `verify-grounding-legacy-phases.json` | 4a3fe4e |
| `verify-grounding-cohort-migration.json` | f4a28ee |
| `verify-grounding-runtime.json` | 926e7d0 |
