import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { ContextPipelineBuildOptions } from "@ar/context";

export const RECEIPT_REVIEW_POLICY = "coding-v2-receipt-review";
export const RECEIPT_REVIEW_PREFIX = `[${RECEIPT_REVIEW_POLICY}] `;
// Fixed advice only: never copy a path, replacement, diff, or hash into the
// trusted system block. A receipt describes a historical write, not current disk.
export const RECEIPT_REVIEW_ADVICE = "Exact edit receipt: the complete previous snapshot and the guarded write receipt match the requested replacement bytes. If both receipts remain visible and sufficient, avoid rereading solely to review that edit. Reread when current bytes matter or requested; perform required verification. This is not a current read or a passed check.";

type History = NonNullable<ContextPipelineBuildOptions["messages"]>;
type RecordValue = Record<string, unknown>;
const MAX_RECEIPT = 16_384;
const MAX_BYTES = 8192;
const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: RecordValue, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function simpleText(value: unknown): value is string {
  // Restrict the replay to well-formed UTF-8 with LF. The production tools
  // handle other newline modes; this advisory intentionally abstains there.
  return typeof value === "string" && Buffer.byteLength(value, "utf8") <= MAX_BYTES
     && !/[\r\0\uFEFF\uD800-\uDFFF]/u.test(value);
}

function pair(messages: History, offset: number, name: string) {
  const request = messages.at(offset - 1), receipt = messages.at(offset);
  if (request?.role !== "assistant" || request.toolCalls?.length !== 1 || receipt?.role !== "tool") return;
  const tool = request.toolCalls[0]!;
  if (!tool.id || tool.name !== name || tool.id !== receipt.toolCallId || !record(tool.args)
      || receipt.content.length > MAX_RECEIPT) return;
  try {
    const output: unknown = JSON.parse(receipt.content);
    if (record(output)) return { id: tool.id, args: tool.args, output };
  } catch {
    // Non-success or preview receipts never qualify.
    return undefined;
  }
}

/** Recognize only two adjacent, single-tool decisions in the same visible
 * history. Both the original snapshot and exact proposed resulting bytes must
 * hash to the respective receipts. No filesystem reads or execution here. */
export function hasExactEditReceipt(cwd: string, messages: History = []): boolean {
  const read = pair(messages, -3, "read_file");
  const edit = pair(messages, -1, "edit_file");
  if (!read || !edit || read.id === edit.id
      || !exactKeys(read.args, ["path", "versioned"]) || read.args.versioned !== true
      || typeof read.args.path !== "string" || !read.args.path || read.args.path.length > 512
      || !exactKeys(edit.args, ["path", "expectedSha256", "oldText", "newText"])
      || edit.args.path !== read.args.path
      || !exactKeys(read.output, ["path", "content", "sha256", "bytes"])
      || !exactKeys(edit.output, ["path", "sha256", "replacements", "diff"])) return false;

  const path = resolve(cwd, read.args.path);
  const { content, sha256, bytes } = read.output;
  const { oldText, newText, expectedSha256 } = edit.args;
  if (read.output.path !== path || edit.output.path !== path
      || !simpleText(content) || !simpleText(oldText) || !oldText.length || !simpleText(newText)
      || bytes !== Buffer.byteLength(content, "utf8") || sha256 !== hash(content) || expectedSha256 !== sha256
      || edit.output.replacements !== 1
      || !Array.isArray(edit.output.diff) || !edit.output.diff.length || edit.output.diff.length > 12
      || !edit.output.diff.every(line => typeof line === "string" && /^[-+] /u.test(line) && !line.includes("[truncated]"))) return false;

  // Reject ambiguity, even if the underlying versioned edit allows selecting
  // the first anchor. Do not use String.replace's special replacement syntax.
  const start = content.indexOf(oldText);
  if (start < 0 || content.indexOf(oldText, start + 1) !== -1) return false;
  const next = content.slice(0, start) + newText + content.slice(start + oldText.length);
  return next !== content && simpleText(next) && edit.output.sha256 === hash(next);
}
