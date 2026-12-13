// Engineering protocol comparison only; actual model quality is NOT_PROVEN.
import {
  mkdtemp,
  realpath,
  mkdir,
  writeFile,
  readFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { observeReadOverlap } from "./observe-read-overlap.mjs";
import { HTTP_SERVICE_FIXTURE_SOURCE } from "./http-service-fixture.mjs";
import { CHECK_BARRIER_URL_FILE, CHECK_FIXTURE_SOURCE, createCheckReadBarrier } from "./check-read-barrier.mjs";
const workflowMessage = (value) => String(value).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
// Observe uncaught failures without changing Node's default failing exit.
process.on("uncaughtExceptionMonitor", error => {
  console.error(`::error title=Managed paired uncaught failure::${workflowMessage(error?.stack ?? error)}`);
});
const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const out = resolve(process.argv[2] ?? ".ci/managed-commands");
await mkdir(out, { recursive: true });
const { createHarness } = await import(
  pathToFileURL(join(root, "packages/harness/dist/index.js"))
);
const { ScriptedModelProvider } = await import(
  pathToFileURL(join(root, "packages/model/dist/index.js"))
);
const { z } = await import(
  pathToFileURL(join(root, "packages/tools/node_modules/zod/index.js"))
);
const { DeterministicPermissionEngine } = await import(
  pathToFileURL(join(root, "packages/security/dist/index.js"))
);
const networkRules = [
  { action: "exec", resource: "network", effect: "deny" },
  {
    action: "exec",
    resource: "network",
    pattern: "http://127.0.0.1:*/**",
    effect: "allow",
  },
];
for (const [target, expected] of [
  ["http://127.0.0.1:12345/health", "allow"],
  ["http://example.invalid/health", "deny"],
])
  assert.equal(
    (
      await new DeterministicPermissionEngine().evaluate(
        {
          action: "exec",
          resource: "network",
          target,
          agentId: "agent_fixture",
          sessionId: "session_fixture",
        },
        { rules: networkRules },
      )
    ).effect,
    expected,
  );
const source = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();
const dirty = execFileSync("git", ["status", "--porcelain"], {
  cwd: root,
  encoding: "utf8",
});
if (dirty)
  throw new Error("freeze a clean candidate commit before paired acceptance");
const registration = {
  source,
  scriptSha256: createHash("sha256")
    .update(await readFile(fileURLToPath(import.meta.url)))
    .digest("hex"),
  kinds: ["overlap-check", "failure-repair", "http-service"],
  pairsPerKind: 8,
  order: "AB BA alternating within each kind",
  budget: {
    turnMs: 15000,
    toolCalls: 30,
    iterations: 30,
    processMs: 5000,
    retainedBytes: 65536,
  },
  paidModelCalls: 0,
  overlapMetric: { version: 2, source: "correlated successful read_file evidence within known native start/exit interval; model-request time is not an action; unknown exit is not positive proof" },
  scope: "causal engineering protocol probe; baseline/candidate gate coordination differs, so durations are not an identical-workload performance comparison or model-quality evidence",
  httpFixture: {
    completion: "health response OR existing production owner deadline",
    independentExpiryMs: null, processBudgetMs: 5000,
    baseline: "synchronous exec reaches owner deadline before probe",
    candidate: "probe closes the live service before owner deadline",
    // Journal admission and process startup can exceed 50ms. An empty
    // exec_start then costs a whole extra durable model/poll round trip
    // before read_file. Spend a small part of the SAME owner budget on
    // startup; still poll for LISTENING if that first receipt isn't ready.
    candidateStartYieldMs: 350,
  },
  checkFixture: { nativeWorkMs: 2000, completion: "native work AND read barrier", baselineGate: "pre-released before synchronous exec", candidateGate: "release only after correlated successful source-file read; remains released for repair attempt", fallbackRelease: false },
  networkPreflight: {
    loopback: "allow",
    external: "deny",
    pattern: "http://127.0.0.1:*/**",
  },
};
await writeFile(
  join(out, "registration.json"),
  JSON.stringify(registration, null, 2) + "\n",
  { flag: "wx" },
);
const all = [];
for (const kind of registration.kinds)
  for (let pair = 0; pair < 8; pair++)
    for (const arm of pair % 2
      ? ["candidate", "baseline"]
      : ["baseline", "candidate"]) {
      const id = `${kind}-${pair + 1}-${arm}`;
      const cwd = await realpath(
        await mkdtemp(join(tmpdir(), "managed-pair-")),
      );
      let h, checkBarrier, ownerIdentity;
      const timeline = [],
        requests = [];
      let stage = "start",
        jobId,
        token = 0,
        failedId,
        state;
      const check = { command: process.execPath, args: ["check.cjs"] };
      await writeFile(
        join(cwd, "source.cjs"),
        "module.exports=" + (kind === "failure-repair" ? "0" : "1") + ";\n",
      );
      await writeFile(
        join(cwd, "check.cjs"),
        CHECK_FIXTURE_SOURCE,
      );
      await writeFile(
        join(cwd, "server.cjs"),
        HTTP_SERVICE_FIXTURE_SOURCE,
      );
      const independent = {
        command: process.execPath,
        args: [
          "-e",
          kind === "http-service"
            ? "const assert=require('node:assert/strict'),fs=require('node:fs');assert.equal(JSON.parse(fs.readFileSync('api-observed.json')).url,'/health')"
            : "require('node:assert/strict').equal(require('./source.cjs'),1);require('node:assert/strict').equal(JSON.parse(require('node:fs').readFileSync('exits.jsonl','utf8').trim().split('\\n').at(-1)).code,0)",
        ],
      };
      for (const args of [
        ["init", "-q"],
        ["config", "user.name", "Harness Acceptance"],
        ["config", "user.email", "harness-acceptance@example.invalid"],
        ["add", "."],
        ["commit", "-qm", "fixed engineering fixture"],
      ])
        execFileSync("git", args, { cwd });
      const command =
        kind === "http-service"
          ? { command: process.execPath, args: ["server.cjs"] }
          : check;
      const provider = {
        id: "managed-paired-script",
        listModels: async () => [
          { id: "offline", capabilities: { contextWindowTokens: 128000 } },
        ],
        createClient: () => ({
          async *generate(request) {
            requests.push(structuredClone(request));
            const last =
              request.messages.filter((m) => m.role === "tool").at(-1)
                ?.content ?? "";
            let data;
            try {
              data = JSON.parse(last);
            } catch {}
            if (data?.jobId) {
              jobId = data.jobId;
              token = data.pollToken;
              state = data.state;
              if (kind === "http-service" && Number.isSafeInteger(data.deadlineAt))
                report.httpDeadlineAt ??= data.deadlineAt;
            }
            timeline.push({
              event: "model",
              stage,
              at: Date.now(),
              observedState: state,
              toolBody: last,
            });
            const call = (name, args) =>
              ScriptedModelProvider.toolCall(name, args);
            if (stage === "start") {
              stage = arm === "candidate" ? "ready" : "read";
              yield* call(arm === "candidate" ? "exec_start" : "exec", {
                ...command,
                ...(arm === "candidate" ? {
                  yieldMs: kind === "http-service" ? registration.httpFixture.candidateStartYieldMs : 50,
                } : {}),
              });
              return;
            }
            if (stage === "ready") {
              if (
                !request.messages.some(
                  (m) =>
                    m.role === "tool" &&
                    (m.content.includes("STARTED") ||
                      m.content.includes("LISTENING")),
                )
              ) {
                yield* call("exec_poll", {
                  jobId,
                  pollToken: token,
                  waitMs: 50,
                });
                return;
              }
              stage = "read";
            }
            if (stage === "read") {
              stage = "observe";
              if (kind !== "http-service" && arm === "candidate") {
                checkBarrier.watchForSuccessfulRead(h.events, ownerIdentity);
              }
              yield* call("read_file", {
                path: kind === "http-service" ? "port.txt" : "source.cjs",
              });
              return;
            }
            if (kind !== "http-service" && arm === "candidate" && stage === "observe" && !checkBarrier.isReleased()) {
              checkBarrier.releaseAfterSuccessfulRead(await h.events.list(ownerIdentity.sessionId), ownerIdentity);
            }
            if (kind === "http-service" && stage === "observe") {
              let port = Number(last.trim());
              if (!port && arm === "candidate") {
                yield* call("read_file", { path: "port.txt" });
                return;
              }
              stage = "stop";
              yield* call("http_probe", {
                url: `http://127.0.0.1:${port}/health`,
              });
              return;
            }
            if (kind === "http-service" && stage === "stop") {
              stage = "finish";
              if (arm === "candidate") {
                yield* call("exec_cancel", { jobId, pollToken: token });
                return;
              }
            }
            if (kind !== "http-service" && stage === "observe") {
              if (arm === "candidate" && state === "running") {
                yield* call("exec_poll", {
                  jobId,
                  pollToken: token,
                  waitMs: 1000,
                });
                return;
              }
              if (kind === "failure-repair") {
                failedId = jobId;
                stage = "retry";
                yield* call("edit_file", {
                  path: "source.cjs",
                  oldText: "module.exports=0;",
                  newText: "module.exports=1;",
                });
                return;
              }
              stage = "finish";
            }
            if (stage === "retry") {
              stage = "recheck";
              yield* call(arm === "candidate" ? "exec_start" : "exec", {
                ...check,
                ...(arm === "candidate"
                  ? { yieldMs: 50, supersedes: failedId }
                  : {}),
              });
              return;
            }
            if (
              stage === "recheck" &&
              arm === "candidate" &&
              state === "running"
            ) {
              yield* call("exec_poll", {
                jobId,
                pollToken: token,
                waitMs: 1000,
              });
              return;
            }
            stage = "finish";
            yield* ScriptedModelProvider.text(
              "Engineering protocol finished; use the actual verification result.",
            );
          },
        }),
      };
      const startedAt = Date.now();
      const report = {
        id,
        arm,
        kind,
        pair,
        source,
        startedAt,
        paidModelCalls: 0,
        userInterventions: 0,
      };
      try {
        if (kind !== "http-service") {
          checkBarrier = await createCheckReadBarrier({ sourcePath: join(cwd, "source.cjs"), preReleased: arm === "baseline" });
          await writeFile(join(cwd, CHECK_BARRIER_URL_FILE), checkBarrier.url);
        }
        h = await createHarness({
          cwd,
          profile: "test",
          dataDir: join(cwd, ".state"),
          modelProvider: provider,
          model: { providerId: provider.id, modelId: "offline" },
          featureFlags: {
            skills: false,
            memory: false,
            mcp: false,
            delegation: false,
          },
          limits: { maxDurationMs: 15000, maxToolCalls: 30 },
          maxIterationsPerTurn: 30,
          sandboxPolicy: {
            filesystem: { mode: "workspace-write", allowedPaths: [cwd] },
            network: { mode: "allowlist", hosts: ["127.0.0.1"] },
            process: { timeoutMs: 5000, maxOutputBytes: 65536 },
          },
          task: {
            id: "paired",
            goal: kind,
            completionPolicy: { requiresVerification: true },
            verification: [{ kind: "command", ...independent }],
          },
          ...(arm === "candidate"
            ? { managedCommands: { enabled: true, maxJobMs: 5000 } }
            : {}),
        });
        h.registry.register({
          name: "http_probe",
          description: "Read the fixture local HTTP health endpoint",
          inputSchema: z.object({ url: z.string().url() }),
          risk: "readonly",
          metadata: {
            name: "http_probe",
            version: "1",
            sideEffect: false,
            process: false,
            filesystem: false,
            network: true,
            interactive: false,
            retry: "safe",
            concurrencySafe: false,
          },
          execute: async ({ url }, context) => {
            try {
              const response = await fetch(url, {
                signal: AbortSignal.any([
                  context.signal,
                  AbortSignal.timeout(1000),
                ]),
              });
              return {
                status: response.ok ? "success" : "failed",
                output: (await response.text()).slice(0, 4096),
              };
            } catch (err) {
              return {
                status: "failed",
                error: {
                  code: "NETWORK_ERROR",
                  message: err.message,
                  retryable: false,
                  safeToRetry: false,
                },
              };
            }
          },
        });
        h.agents[0].tools.allow.push("http_probe");
        h.agents[0].permissions.rules.unshift({
          action: "exec",
          resource: "network",
          pattern: "http://127.0.0.1:*/**",
          effect: "allow",
        });
        const session = await h.runtime.createSession({
          agent: h.agents[0],
          cwd,
        });
        const turn = await h.runtime.startTurn(session.id, kind);
        ownerIdentity = { sessionId: session.id, turnId: turn.id };
        const outcome = await h.runtime.runTurn(
          session.id,
          turn.id,
          new AbortController().signal,
        );
        report.outcome = outcome;
        report.events = await h.events.list(session.id);
        report.requests = requests;
        report.timeline = timeline;
        try {
          execFileSync(independent.command, independent.args, {
            cwd,
            stdio: "pipe",
            timeout: 5000,
          });
          report.independentExit = 0;
        } catch (err) {
          report.independentExit = err.status ?? -1;
          report.independentError = err.stderr?.toString();
        }
        report.starts = (
          await readFile(join(cwd, "starts.jsonl"), "utf8").catch(() => "")
        )
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(JSON.parse);
        report.exits = (
          await readFile(join(cwd, "exits.jsonl"), "utf8").catch(() => "")
        )
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(JSON.parse);
        const overlap = observeReadOverlap({
          events: report.events, starts: report.starts, exits: report.exits,
          sourcePath: join(cwd, kind === "http-service" ? "port.txt" : "source.cjs"),
        });
        report.overlapObserved = overlap.overlapObserved;
        report.readObservations = overlap.reads;
        report.commandIntervals = overlap.commandIntervals;
        report.readSource = join(cwd, kind === "http-service" ? "port.txt" : "source.cjs");
        // Retain scheduling data for diagnosis; it cannot establish read overlap.
        report.modelObserveAt = timeline.find(e => e.stage === "observe")?.at;
        report.outputBytes = requests.reduce(
          (n, r) =>
            n +
            r.messages
              .filter((m) => m.role === "tool")
              .reduce((s, m) => s + Buffer.byteLength(m.content), 0),
          0,
        );
        report.toolCalls = outcome.toolCalls;
        report.expectedStarts = kind === "failure-repair" ? 2 : 1;
        report.duplicateStarts = Math.max(
          0,
          report.starts.length - report.expectedStarts,
        );
      } catch (err) {
        report.error = String(err.stack ?? err);
        report.independentExit = -1;
      } finally {
        if (h)
          await h.close().catch((err) => {
            report.cleanupError = String(err);
          });
        if (checkBarrier) {
          await checkBarrier.close().catch(err => { report.cleanupError ??= String(err); });
          report.checkBarrier = checkBarrier.snapshot();
        }
        report.cleanupAlive = (report.starts ?? [])
          .filter((s) => {
            try {
              process.kill(s.pid, 0);
              return true;
            } catch {
              return false;
            }
          })
          .map((s) => s.pid);
        report.durationMs = Date.now() - startedAt;
        await writeFile(
          join(out, id + ".json"),
          JSON.stringify(report, null, 2) + "\n",
          { flag: "wx" },
        );
        await rm(cwd, { recursive: true, force: true });
      }
      all.push(report);
      console.log(
        JSON.stringify({
          id,
          exit: report.independentExit,
          overlap: report.overlapObserved,
          starts: report.starts?.length,
          durationMs: report.durationMs,
          error: report.error,
        }),
      );
    }
const summary = {
  ...registration,
  arms: all.length,
  baselinePass: all.filter(
    (r) => r.arm === "baseline" && r.independentExit === 0,
  ).length,
  candidatePass: all.filter(
    (r) => r.arm === "candidate" && r.independentExit === 0,
  ).length,
  candidateVerified: all.filter(r => r.arm === "candidate" && r.independentExit === 0 && r.outcome?.status === "completed" && r.outcome?.grade === "verified_complete").length,
  candidateOverlap: all.filter(
    (r) =>
      r.arm === "candidate" && r.kind !== "http-service" && r.overlapObserved,
  ).length,
  duplicateStarts: all.reduce((s, r) => s + (r.duplicateStarts ?? 0), 0),
  failures: all
    .filter(
      (r) =>
        r.error ||
        r.cleanupError ||
        r.cleanupAlive.length ||
        (r.arm === "candidate" && (r.independentExit !== 0 || r.outcome?.status !== "completed" || r.outcome?.grade !== "verified_complete")),
    )
    .map((r) => r.id),
  paidModelCalls: 0,
  modelQuality: "NOT_PROVEN",
};
await writeFile(
  join(out, "summary.json"),
  JSON.stringify(summary, null, 2) + "\n",
  { flag: "wx" },
);
// Keep exact failed-arm diagnostics in the job annotation as well as the raw
// artifact. A generic process exit is insufficient when artifact downloads are
// unavailable. The original acceptance assertions below remain authoritative.
if (summary.arms !== 48 || summary.failures.length !== 0 || summary.candidatePass !== 24 || summary.candidateVerified !== 24
  || summary.candidatePass < summary.baselinePass || summary.duplicateStarts !== 0 || summary.candidateOverlap !== 16) {
  const diagnostic = {
    source, arms: summary.arms, baselinePass: summary.baselinePass,
    candidatePass: summary.candidatePass, candidateVerified: summary.candidateVerified, candidateOverlap: summary.candidateOverlap,
    duplicateStarts: summary.duplicateStarts, failures: summary.failures,
    observations: all.filter(r => summary.failures.includes(r.id) || (r.duplicateStarts ?? 0) > 0
      || (r.arm === "candidate" && r.kind !== "http-service" && !r.overlapObserved)).map(r => ({
      id: r.id, kind: r.kind, arm: r.arm, independentExit: r.independentExit,
      status: r.outcome?.status, grade: r.outcome?.grade, error: r.error,
      independentError: r.independentError, cleanupError: r.cleanupError,
      cleanupAlive: r.cleanupAlive, overlapObserved: r.overlapObserved,
      starts: r.starts, exits: r.exits, readSource: r.readSource,
      readObservations: r.readObservations, commandIntervals: r.commandIntervals, modelObserveAt: r.modelObserveAt,
      checkBarrier: r.checkBarrier,
      httpDeadlineAt: r.httpDeadlineAt,
      httpCalls: r.kind !== "http-service" ? undefined : r.events?.filter(e =>
        ["exec_start", "exec_poll", "http_probe"].includes(e.payload?.tool) &&
        (e.type === "tool.started" || (e.type === "tool.completed" && e.payload.status !== undefined))
      ).map(e => ({ at: e.timestamp, tool: e.payload.tool, status: e.payload.status ?? "started" })),
      readEvents: r.events?.filter(e => e.type === "tool.completed" && e.payload?.tool === "read_file" && e.payload?.status !== undefined).map(e => ({ timestamp: e.timestamp, sequence: e.sequence, sessionId: e.sessionId, turnId: e.turnId, payload: e.payload })),
      observations: r.timeline?.filter(e => e.stage === "observe").map(e => ({ at: e.at, stage: e.stage })),
    })),
  };
  await writeFile(join(out, "failure-context.json"), JSON.stringify(diagnostic, null, 2) + "\n", { flag: "wx" });
  const message = workflowMessage(JSON.stringify(diagnostic));
  console.error(`::error title=Managed paired acceptance failed::${message}`);
}
assert.equal(summary.arms, 48);
assert.equal(summary.failures.length, 0);
assert.equal(summary.candidatePass, 24);
assert.equal(summary.candidateVerified, 24);
assert(summary.candidatePass >= summary.baselinePass);
assert.equal(summary.duplicateStarts, 0);
assert.equal(summary.candidateOverlap, 16);
// Bind the successful gate to its actual counts even when raw artifacts cannot
// be downloaded. This is a summary, not a substitute for individual arm files.
console.log(`::notice title=Managed paired acceptance receipt::${workflowMessage(JSON.stringify({
  source, platform: process.platform, nodeVersion: process.version, arms: summary.arms,
  baselinePass: summary.baselinePass, candidatePass: summary.candidatePass,
  candidateVerified: summary.candidateVerified, candidateOverlap: summary.candidateOverlap,
  duplicateStarts: summary.duplicateStarts, failures: summary.failures, budget: summary.budget,
  summarySha256: createHash('sha256').update(await readFile(join(out, 'summary.json'))).digest('hex'),
  paidModelCalls: 0, modelQuality: 'NOT_PROVEN',
}))}`);
