import type { ToolDefinition, ToolResult, VerificationSpec } from "@ar/contracts";
import { protectToolOutputText } from "@ar/core";
import { detectPromptInjection, redactSecrets } from "@ar/security";
import type { ExecInput, ExecOutput } from "@ar/tools";

export const TOOL_OUTPUT_INLINE_BYTES = 64 * 1024;
const PREVIEW_EDGE = 2000;
const EXCERPT_BYTES = 512;
const MAX_EXCERPTS = 3;

// Prefer concrete failure lines over "errors: 0", progress, and quoted prose.
// Keep the original text, not a parsed instruction or an executable suggestion.
const exception = /^(?:AssertionError(?: \[ERR_ASSERTION\])?|SyntaxError): \S/;
const compiler = /^(?:[A-Za-z]:)?[^:\t\r\n]{1,240}\.(?:[cm]?[jt]sx?\(\d+,\d+\): error TS\d{3,6}|[a-zA-Z0-9]{1,12}:\d+:\d+: (?:fatal )?error): \S/;

type DiagnosticExcerpt = { stream: "stdout" | "stderr"; line: number; text: string };
type Excerpts = {
  diagnosticExcerpt: DiagnosticExcerpt;
  additionalDiagnosticExcerpts?: DiagnosticExcerpt[];
};

/** Preserve the existing first omitted line and fit distinct later failures
 * in the same preview allocation. Never truncate an individual diagnostic. */
function omittedDiagnostics(output: ExecOutput): Excerpts | undefined {
  const { stdout, stderr } = output;
  const bytes = Buffer.byteLength(stdout) + Buffer.byteLength(stderr);
  if (bytes <= TOOL_OUTPUT_INLINE_BYTES || bytes > 2 * 1024 * 1024) return;
  let excerpts: Excerpts | undefined;
  const seen = new Set<string>();
  for (const stream of ["stdout", "stderr"] as const) {
    const text = output[stream];
    // Only complete lines of the captured prefixes. Never tap the uncapped
    // stream or assume an unterminated last line was fully captured.
    let start = 0;
    for (let line = 1; start < text.length; line++) {
      const end = text.indexOf("\n", start);
      if (end < 0) break;
      if (end - start <= EXCERPT_BYTES) {
        const value = text.slice(start, end).replace(/\r$/, "");
        const trimmed = value.trimStart();
        if (exception.test(trimmed) || compiler.test(trimmed)) {
          // Conservative lower bounds: JSON escaping only adds bytes. Don't
          // displace an existing leading diagnostic to show a different one.
          const before = start + (stream === "stderr" ? stdout.length : 0);
          const after = text.length - end + (stream === "stdout" ? stderr.length : 0);
          if (before < PREVIEW_EDGE || after < PREVIEW_EDGE) {
            // Preserve the original conservative decision when the first
            // diagnostic is already visible. Do not evict an earlier excerpt
            // because a subsequent line is visible in the preview.
            if (!excerpts) return;
          } else if (!seen.has(trimmed)) {
            const hint = { stream, line, text: value };
            if (!excerpts) {
              const first = { diagnosticExcerpt: hint };
              if (Buffer.byteLength(JSON.stringify(first)) > EXCERPT_BYTES) return;
              excerpts = first;
              seen.add(trimmed);
            } else {
              const candidate = {
                ...excerpts, additionalDiagnosticExcerpts: [...(excerpts.additionalDiagnosticExcerpts ?? []), hint],
              };
              if (Buffer.byteLength(JSON.stringify(candidate)) <= EXCERPT_BYTES) {
                excerpts = candidate;
                seen.add(trimmed);
                if (seen.size === MAX_EXCERPTS) return excerpts;
              }
            }
          }
        }
      }
      start = end + 1;
    }
  }
  return excerpts;
}

/** Composition-time decorator for the native exec tool. The verifier still
 * receives exactly the original exit status, streams and error. The excerpts fit
 * inside the existing head preview; diagnostic tails keep their original slot. */
export function withVerificationFeedback(tool: ToolDefinition, specs?: readonly VerificationSpec[]): ToolDefinition {
  if (tool.name !== "exec") return tool;
  const checks = specs?.filter(spec => spec.kind === "command");
  if (!checks?.length) return tool;

  return {
    ...tool,
    async execute(raw, context) {
      const result = await tool.execute(raw, context) as ToolResult<ExecOutput>;
      const input = raw as ExecInput;
      const output = result.output;
      if (result.status !== "failed" || !output || output.exitCode === null || output.exitCode === 0 ||
          input.cwd !== undefined || input.env !== undefined ||
          !checks.some(spec => spec.command === input.command && JSON.stringify(spec.args) === JSON.stringify(input.args))) {
        return result;
      }
      const excerpts = omittedDiagnostics(output);
      if (!excerpts) return result;

      // An isolated line might lose the context of a multi-line secret. Only
      // duplicate from an unchanged, inspected payload. Runtime still protects
      // the entire final result and owns redaction/denial events and artifacts.
      const original = JSON.stringify(output);
      const safe = protectToolOutputText(original, { redact: redactSecrets, detect: detectPromptInjection });
      if (safe.redacted || safe.injection.hasInjection || safe.content !== original) return result;

      const { exitCode, ...rest } = output;
      return { ...result, output: { exitCode, ...excerpts, ...rest } };
    },
  };
}
