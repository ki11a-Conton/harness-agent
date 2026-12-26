# Select only required local runtime probes

## Inspiration

Codex's diagnostics support an explicit limited check set instead of running
all checks (pinned
https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/cli/src/doctor.rs#L160-L176).
Harness adapts the selective diagnostics idea for its existing fixed local
runtime probe allowlist. It does not adopt the network checks.

## Behavior

`env_snapshot.runtimeNames` may select 1–12 distinct names from the existing
allowlist. It is mutually exclusive with `probeLimit`. The existing executable
and argv pairs, timeouts, output caps, process approval, cancellation and
environment-value redaction are unchanged. All other snapshot sections still
run, including Git state inspection independent of whether its runtime version
was requested. No additional executables are allowed. Legacy probeLimit
behavior and output are unchanged.

`runtimeSelection.requested` and `.omitted` are reported in canonical allowlist
order; omission means NOT MEASURED (not missing). A selected failed/unusable
version probe remains found=false/version=null. Package manager detection from
a lockfile is unchanged, while its version and no-lockfile npm fallback depend
on the selected runtime measurements.

## Offline acceptance

Compile both roots, execute:
`node scripts/research/env-runtime-selection.mjs /path/to/baseline`.

- Exact base fixtures: 10 red, two controls already green (permission/cancel
  and legacy). Candidate 12/12 green. Fixed-argv/selective call spy verifies
  only selected version processes run, canonical order, unmeasured vs failed,
  direct malformed input and permission/cancel refusal, redacted Git remote.
- Actual compiled CLI, two successful paired tasks using scripted loopback
  provider, one denied paired task. Dense (Git version needed): 10→1 recorded
  runtime probes, 1382→1037 bytes of snapshot response (actual bytes vary with
  version output; prior run 1400→1037). Other Git state probes remain.
  Requests 4→4, tools 3→3, approvals 3→3, same exact artifact/version SHA and
  independent verifier once, other files untouched.
- Sparse (Node version needed, first prefix): 1→1 probes, 886→886 response
  bytes; artifact, verifier and requests/tools/approvals unchanged.
- Denying snapshot and subsequent verification: 0 approvals; both exit 1; no
  edit or verified_complete, no verification marker. The direct mocked
  orchestrator permission-denial test proves no process started.
- Schema increases 490→1072 serialized bytes; no claim about total bytes,
  actual token savings, real model quality or latency. No paid calls; native
  Windows execution not tested locally.
