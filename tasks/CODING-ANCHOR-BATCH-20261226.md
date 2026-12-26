# Bounded exact-anchor batch preflight
Aider's [pinned EditBlockCoder](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_coder.py) parses multiple SEARCH/REPLACE edits and reports matching failures. Harness already supports guarded disjoint batch edits, but sequential exact-anchor reads can require a separate request for each block and may observe different versions. This change borrows the multiple exact-block idea, **not** Aider's writes, fuzzy matching or fallback to other files.

Opt in with `read_file({path,versioned:true,anchors:[blockA,blockB],maxBytes:...})`. Two to eight distinct whole-line blocks must match uniquely and disjointly in one authorized regular file snapshot (256 KiB, 8192 lines, each anchor at most 4096 characters and 32 lines). The positions in `anchors` follow input order; `ranges` contains exact block content in source order, no automatically added neighbors. All requested content must fit the shared byte cap; no partial output or inferred edit authorization. The raw file hash is checked again by the existing guarded edit API, and normal sandbox permissions still apply. A changed source, missing, ambiguous, overlapping, too large, binary or unsupported source fails without a usable partial receipt. Existing single-anchor, scope, pagination and full reads retain shape and behavior.

## Actual offline CLI replay
Compile baseline and candidate separately and execute:
```sh
node scripts/research/read-anchor-batch.mjs /path/to/baseline /path/to/candidate
```

The scripted HTTP peer selects the tool capability advertised by the actual CLI. The dense task corrects two known exact blocks in one file separated by 2400 unrelated lines with the same strict batch edit and independent Node verification. Both sides verify exact artifact and unchanged verifier, and report the host grade. Small single-anchor and explicit separate-read tasks use the same old path; wrong and denied verification controls must not yield verified completion. This is controlled offline evidence, not a generalization to paid models or token billing.

| scenario | baseline model requests / tools / approvals / read receipt bytes | candidate |
|---|---:|---:|
| dense | 4 / 3 / 2 / 571 | 3 / 2 / 2 / 362 |
| single | 3 / 2 / 2 / 263 | 3 / 2 / 2 / 263 |
| explicit separate reads | 4 / 3 / 2 / 571 | 4 / 3 / 2 / 571 |

The two read receipts in baseline and candidate's combined receipt provide exact source coordinates and one common version; the candidate needs only one read call. Local Linux only; Windows and real model quality are not claimed.
