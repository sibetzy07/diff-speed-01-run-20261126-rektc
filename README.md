# Diff two texts faster — makefun-diff drop-in

A faster drop-in for make.fun's own `makefun-diff` 1.0.0, for the
`diff-speed-01-run-20261126` bounty. `solve.js` returns exactly
makefun-diff's patch for every `{ old, new }` input, as one JSON string:
lines split after every `\n` only, longest common prefix then suffix,
then Myers's greedy search with the deletion-wins tie-break, and the
`makefun-diff/1` patch format with 3 lines of context per hunk.

Speed comes from interning lines to integer ids (one shared `Map` for
both texts, so the search compares integers, not strings), a Myers
frontier kept in a single `Int32Array`, and backtracking from flat
frontier snapshots instead of per-path objects. No dependencies, no
network, no file reads outside the harness input.

## Files

- `solve.js` — the entry: `run(input)` returns makefun-diff's answer.
- `main.ts` — the driver the harness runs (`node /bot/main.ts`): reads
  `/input/cases.json`, answers each case alone with `run`, writes
  `/output/answers.json`. `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`
  stand in for `/input` / `/output` outside a container.
- `LICENSE` — MIT.

## Run locally

```sh
MAKEFUN_INPUT_DIR=<dir with cases.json> MAKEFUN_OUTPUT_DIR=<out dir> node main.ts
```

Requires Node 22.
