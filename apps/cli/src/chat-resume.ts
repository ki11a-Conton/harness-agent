import type { Session } from "@ar/contracts";
import type { CommandDeps } from "./commands.js";

/** The host owns the effective store and prompt. In particular, a question
 * parked by a default run (legacy) cannot resume under chat's coding-v1. */
export function chatResumeLines(session: Pick<Session, "id" | "cwd">,
  deps: Pick<CommandDeps, "doctor" | "resolvedConfig" | "resumeVerification">,
  platform = process.platform): string[] {
  const { dataDir } = deps.doctor;
  if (!dataDir) return ["resume unavailable: in-memory session; use --data-dir for future sessions"];
  const check = deps.resumeVerification;
  const args = ["agent", "chat", session.cwd, "--resume", session.id, "--data-dir", dataDir];
  if (check?.source === "flag") args.push("--verify", check.command);
  const notes = check?.source === "environment"
    ? ["Keep HARNESS_MANAGED_COMMANDS and HARNESS_VERIFY_COMMAND set to their original values."] : [];
  const prompt = deps.resolvedConfig?.value.agentPromptPolicy?.version ?? "legacy";
  const windows = platform === "win32";
  // Do not emit a multiline/terminal-control shell snippet. PowerShell also
  // interprets smart quotes as delimiters. Preserve such argv as data instead.
  if ([...args, prompt].some(value => /[\p{Cc}\u2028\u2029]/u.test(value) || windows && /[\u2018-\u201f]/u.test(value))) {
    const json = JSON.stringify({ HARNESS_AGENT_PROMPT: prompt, argv: args })
      .replace(/[\p{Cc}\u2028\u2029]/gu, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
    return [...notes, `resume settings (JSON, not a shell command): ${json}`];
  }
  const quote = (value: string) => /^[a-zA-Z0-9_./:-]+$/.test(value)
    ? value : "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
  const command = args.map(quote).join(" ");
  if (!windows) {
    const env = prompt === "coding-v1" ? "" : `HARNESS_AGENT_PROMPT=${quote(prompt)} `;
    return [...notes, `resume: ${env}${command}`];
  }
  // Scope overrides to the copied invocation, not the next PowerShell command.
  const invocation = prompt === "coding-v1" ? command :
    `& { $old = $env:HARNESS_AGENT_PROMPT; try { $env:HARNESS_AGENT_PROMPT = '${prompt.replaceAll("'", "''")}'; ${command} } finally { $env:HARNESS_AGENT_PROMPT = $old } }`;
  return [...notes, `resume (PowerShell 7.3+): ${invocation}`];
}
