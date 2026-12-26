# Exact syntax identifier spelling (opt-in)

## Source and rationale

[Aider's pinned repository-map implementation](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L453-L458)
keys definitions and references by the original parser tag name. Harness's
syntax navigation currently case-folds and NFKC-normalizes each name. This
helps discovery when spelling is uncertain but can mix distinct identifiers
in case-sensitive languages and consume the result budget before reaching
the intended file.

Use an explicit constrained lookup, for example:

```json
{"symbol":"quote","path":"src","mode":"syntax","role":"definition","nameMatch":"exact","maxResults":1}
```

It compares the original parser tag spelling before the shared result and
output-byte caps. The response echoes `nameMatch:"exact"`; completeness
concerns exact spelling within the selected scope and optional role, and
still depends on the bounded index completing. It is not semantic binding
or a claim about language-specific identifier escapes/normalization. An
empty partial result is not proof of absence. Omit the option for unchanged
legacy folded behavior; lexical mode and the optional call-site definition
mode reject it. No new file access, indexing budget, permission, edit
authority or verification is introduced.

## Reproduction

Run the focused `syntax-exact-name.regressions.test.ts` test via Vitest.
Baseline: eight new behavior/guard tests fail, one legacy control passes;
candidate: all nine pass; an additional output-byte-cap regression also passes. Covers uppercase collision before result cap,
fullwidth and composed/decomposed Unicode spellings, role filtering, missing
and oversized source, default shape, schema variants, permission denial,
scope and link handling and cancellation.

Build both exact-base and candidate CLI checkouts (`pnpm exec tsc -b --force`),
then run `node scripts/research/syntax-exact-name.mjs /path/to/compiled-baseline`.
The script uses a local scripted OpenAI-compatible SSE provider and the real
CLI with ordinary permission prompts. The dense case puts twenty distinct
capitalized definitions before a lowercase definition, the sparse case
removes them. Each successful run requires a matching versioned source hash,
strict edit receipt, identical final files and a separate verifier that checks
the exported function's behavior and records precisely one successful run.
Denied mutation/verification must leave all source files untouched and no
verification marker. No paid model, native Windows run, semantic correctness
or real-model accuracy/token-cost claim.


## Observed measurements

Exact main `9818214e` versus candidate, local compiled CLI, paired dense,
sparse, and denied fixtures:

| Case | Provider requests | Model tool calls | Discovery receipt bytes | Allowed approvals |
| --- | ---: | ---: | ---: | ---: |
| Dense | 5 → 4 | 4 → 3 | 5840 → 477 | 2 → 2 |
| Sparse | 4 → 4 | 3 → 3 | 456 → 476 | 2 → 2 |
| Denied (exit 1 both) | 7 → 6 | 4 → 3 | 5840 → 477 | 0 → 0 |

Successful output SHA-256: `3dccaab95676793f854396c0767dbfc19de15d369213d5c1b6517fbe4b17532a`.
Both versions run the independent verifier exactly once per success.
Denied runs have no mutation or verifier marker. Tool-advertisement JSON
grows from 1293 to 1605 bytes (+312); sparse receipt grows 20 bytes.
The measurements count only discovery receipts, not the full prompt or
total token usage, and do not demonstrate actual model decision quality.
