# Kind-focused command discovery

[Aider's pinned lint selection](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py) chooses a relevant configured lint command based on source language instead of presenting every runner. Borrow that task-specific selection principle, not its command execution. Harness previously allowed exact known package/script filters, but when the required verification category is known and no manifest or script key is known, a flood of unrelated scripts can crowd out real Makefile/CI verification candidates.

Opt in via `discover_commands({kind:"lint",includeInvocations:true})` (test/build/lint/typecheck/check/verify). Use the existing classification and bounded source enumeration, select candidates of that kind **before** the existing 60-output ranking limit, and retain deterministic ordering, source provenance, package-manager/Makefile invocation semantics, permissions and the existing source/traversal limits. `kindSelection` reports matching, excluded and omitted counts explicitly scoped to **discovered-candidates**, not repository-wide completeness (including zero matches). Existing partial traversal flags, source collection bounds, and guidance limitations remain. No filesystem probe beyond existing discovery or automatic command execution. Optional packageFile narrows package selection; exact scriptName and kind are mutually exclusive to avoid ambiguous selector semantics. Ordinary exact script and broad discovery remain unchanged.

## Actual CLI pair
Compile baseline and candidate; run `node scripts/research/command-kind-discovery.mjs /path/baseline /path/candidate`. The real CLI scripted loopback finds the Makefile lint entrypoint, reads the actual checker, repairs one guarded file, and uses host and independent `make -f Makefile lint` (including its prerequisite). The dense fixture has 72 unrelated package test scripts. Without selection the 60-candidate cap forces a separate read of Makefile; with kind selection the real lint command is retained. Same strict edit, checked source and independently executed verification; no paid model.

| scenario | baseline requests/tools/approvals; discovery + fallback bytes | candidate |
|---|---|---|
| dense | 6/5/2; 13892 | 5/4/2; 463 |
| small (2 scripts) | 5/4/2; 812 | 5/4/2; 812 |
| explicit broad inventory | 6/5/2; 13892 | 6/5/2; 13892 |

Wrong and denied verification must exit nonzero and never claim verified completion. Linux only; actual paid-model effects, token accounting and native Windows unmeasured.
