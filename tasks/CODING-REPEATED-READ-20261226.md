# Fresh version comparison without repeated model-facing content

Aider's [pinned RepoMap source](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py) checks file modification state before reusing cached tags. Harness borrows the version-validation principle, not its mtime-only cache: a model with a complete earlier versioned read can voluntarily request `read_file({path,versioned:true,compareSha256:previous.sha256})` to confirm the exact current bytes while reducing repeated model-facing content.

The tool performs the ordinary full bounded/versioned read and fresh raw SHA-256, file coordination and post-read identity checks; its underlying ToolResult still has all original content. The existing runtime security boundary processes the full result first. Only then, if the raw result is unmodified by security hooks, no injection was detected, the normal inline budget permits the full result, and a prior complete read with identical path/hash/bytes/content and matching tool-call ownership is in the **actual current request history** within 40 messages and the same turn, the model-facing view can omit the duplicate content and include `unchanged:true`. No proof from a caller-supplied hash alone; no persisted-history fallback for trimmed/compacted content. A changed file, missing prior evidence, any selectors, redaction, blocked injection or full result over the inline limit retain their ordinary behavior (selectors are rejected; changed content is returned). Future model context may discard prior content: ordinary read_file without compareSha256 explicitly rereads content. The result is not new content or authorization; subsequent writes still require existing strict version guard, approval, and host verification.

## Actual CLI paired comparison
Run compiled base and candidate: `node scripts/research/repeated-read-receipt.mjs /path/base /path/candidate`. An offline scripted peer selects the advertised capability, first reads the full source, runs an approved precheck, rechecks current version, then performs an identical strict edit and independent host verification. No live paid provider or actual token savings claimed.

| scenario | baseline request/tool/approval count; second read bytes | candidate |
|---|---|---|
| dense | 5/4/3; 9202 | 5/4/3; 152 |
| small (normal read) | 5/4/3; 209 | 5/4/3; 209 |
| explicit full reread | 5/4/3; 9202 | 5/4/3; 9202 |
| changed source | 5/4/3; 9202 | 5/4/3; 9220 |

Dense second receipt bytes reduced 98.35%; exact revised source and independent verifier unchanged. Changed-source command alters an unrelated field; candidate returns full current body and new hash and preserves it on edit. Wrong and denied verifier controls must never report verified completion. Unit tests check false prior evidence, model-visible compaction, tiny budget, security, same-size/same-time content changes, cancellation, resource cap and stale edit. Linux only.
