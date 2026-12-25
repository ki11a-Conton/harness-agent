import { isAbsolute, resolve } from "node:path";
import type { Session } from "@ar/contracts";
import type { AgentSummary } from "@ar/gateway";
import { chatTurns } from "./chat-turns.js";
import { runSessionTurn, type CommandDeps, type CommandResult } from "./commands.js";
import { chatReply } from "./chat-reply.js";
import { chatResumeLines } from "./chat-resume.js";
import { chatChanges } from "./chat-changes.js";
import { chatUsage } from "./chat-usage.js";
import { terminalText } from "./terminal-text.js";

export interface ChatArguments { cwd: string; resume?: string; continue?: boolean; verificationCommand?: string }

/** Strict flags keep a typo from changing the workspace or silently starting
 * a fresh conversation instead of resuming the requested one. */
export function parseChatArguments(args: string[], defaultCwd = process.cwd()): ChatArguments {
  let cwd: string | undefined;
  let resume: string | undefined;
  let continueLatest = false;
  let verificationCommand: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const value = args[i]!;
    if (value === "--continue") {
      if (continueLatest) throw new Error("duplicate --continue");
      continueLatest = true;
    } else if (value === "--resume" || value === "--verify") {
      const next = args[++i];
      if (next === undefined || !next.trim() || next.startsWith("--")) throw new Error(`${value} requires a value`);
      if (value === "--resume") {
        if (resume !== undefined) throw new Error("duplicate --resume");
        resume = next;
      } else {
        if (verificationCommand !== undefined) throw new Error("duplicate --verify");
        verificationCommand = next;
      }
    } else if (value.startsWith("--")) {
      throw new Error(`unknown chat option: ${value}`);
    } else {
      if (cwd !== undefined) throw new Error("chat accepts one project directory");
      cwd = value;
    }
  }
  if (continueLatest && resume !== undefined) throw new Error("--continue and --resume cannot be used together");
  return { cwd: resolve(cwd ?? defaultCwd), ...(resume !== undefined ? { resume } : {}), ...(continueLatest ? { continue: true } : {}),
    ...(verificationCommand !== undefined ? { verificationCommand } : {}) };
}

/** The store lists by creation time. Rank durable metadata only; children can
 * be delegated workers, and a relative saved cwd cannot identify a project
 * across invocations. Never search backwards for a compatible session. */
function latestProjectSession(sessions: Session[], cwd: string): Session {
  let latest: Session | undefined;
  let tied = false;
  for (const candidate of sessions) {
    if (candidate.parentId !== undefined || !isAbsolute(candidate.cwd) || resolve(candidate.cwd) !== cwd) continue;
    if (!Number.isFinite(candidate.updatedAt)) throw new Error("invalid session timestamp; choose --resume <sessionId>");
    if (!latest || candidate.updatedAt > latest.updatedAt) {
      latest = candidate;
      tied = false;
    } else if (candidate.updatedAt === latest.updatedAt) tied = true;
  }
  if (!latest) throw new Error("no saved top-level session for this project; check the project directory and --data-dir, or omit --continue to start a new chat");
  if (tied) throw new Error("multiple sessions share the latest update; list IDs with agent sessions --data-dir <chat-data-dir> and choose --resume <sessionId>");
  if (typeof latest.id !== "string" || !latest.id) throw new Error("invalid latest session ID");
  if (latest.status !== "active") throw new Error("the latest session is not active; choose --resume <sessionId> or start a new chat");
  return latest;
}

export async function chatCommand(args: string[], deps: CommandDeps): Promise<CommandResult> {
  const host = deps.chatHost;
  if (host === undefined) return { exitCode: 1, lines: ["agent chat: no interactive host configured"] };
  try {
    const options = parseChatArguments(args);
    const agents = await deps.rpc.request("agent.list") as AgentSummary[];
    if (agents.length === 0) throw new Error("no agents registered");
    const create = async () => deps.rpc.request("session.create", { agentId: agents[0]!.id, cwd: options.cwd }) as Promise<Session>;
    const latest = options.continue ? latestProjectSession(await deps.store.listSessions(), options.cwd) : undefined;
    const resumeId = latest ? latest.id : options.resume;
    let session: Session;
    if (resumeId !== undefined) {
      // Check the project before loading the actor. Resume then performs the
      // existing frozen-config check; it must never fork or silently replace it.
      const previous = await deps.store.getSession(resumeId as Session["id"]);
      if (previous === undefined) throw new Error(`unknown session: ${resumeId}`);
      if (latest && (previous.id !== latest.id || previous.cwd !== latest.cwd || previous.parentId !== undefined ||
          previous.updatedAt !== latest.updatedAt || previous.status !== latest.status)) {
        throw new Error("latest session metadata changed; choose --resume <sessionId>");
      }
      if (resolve(previous.cwd) !== options.cwd) throw new Error(`session belongs to project ${JSON.stringify(previous.cwd)}; select that directory to resume`);
      session = await deps.rpc.request("session.resume", { sessionId: previous.id }) as Session;
      const history = await deps.store.listMessages(session.id);
      for (const message of history) {
        // Compaction handoffs also have the assistant role, but are not replies.
        if (message.contextCheckpoint !== undefined) continue;
        if (message.role !== "user" && (message.role !== "assistant" || !message.content)) continue;
        const speaker = message.role === "user" ? "you" : message.incomplete ? "agent [incomplete]" : "agent";
        host.write(`${speaker}: ${terminalText(message.content)}`);
      }
    } else session = await create();
    host.write(`chat: session ${session.id}`);
    host.write(`project: ${session.cwd}`);
    host.write(`data: ${deps.doctor.dataDir ?? "in-memory (configure a persistent data directory to resume after exit)"}`);
    host.write("/help for commands; /quit exits. Ctrl-C cancels the current turn; the session is kept.");
    let exitCode = 0;
    if (resumeId !== undefined) {
      const waiting = (await deps.store.listTurns(session.id)).filter(turn => turn.status === "waiting_for_user");
      if (waiting.length > 1) throw new Error("multiple parked questions require recovery before starting another task");
      if (waiting[0]) {
        const event = (await deps.events.list(session.id)).filter(event => event.type === "ask.user_asked" && event.turnId === waiting[0]!.id).at(-1);
        const question = typeof event?.payload.askId === "string" ? await deps.askUserStore?.get(event.payload.askId as import("@ar/contracts").AskId) : undefined;
        if (!question || question.sessionId !== session.id || question.turnId !== waiting[0].id) throw new Error("parked question identity is unavailable; recover this session before starting another task");
        const runHost = host.beginTurn();
        try {
          const result = await runSessionTurn(session, "", { ...deps, runHost }, { turnId: waiting[0].id, question });
          exitCode = result.exitCode; for (const line of result.lines) host.write(line);
          if ((await deps.store.getTurn(waiting[0].id))?.status === "waiting_for_user") return { exitCode, lines: [`chat paused: session ${session.id}; the question remains unanswered`] };
        } finally { host.endTurn(); }
      }
    }
    for (;;) {
      const text = await host.readMessage();
      if (text === undefined || text.trim() === "/quit" || text.trim() === "/exit") break;
      if (/^\/turns\b/iu.test(text.trim())) {
        if (text.trim() !== "/turns") host.write("usage: /turns");
        else {
          try { for (const line of await chatTurns(session, deps)) host.write(line); }
          catch { host.write("turns unavailable: could not read session history"); }
        }
        continue;
      }
      if (text.trim() === "/help") host.write("/turns  List the last 10 turns with status and recorded outcome grade.");
      if (!text.trim()) continue;
      if (text.trim() === "/reply") {
        try { host.write(await chatReply(session, deps)); }
        catch { host.write("reply unavailable: could not read session history"); }
        continue;
      }
      const hasReplyArgs = /^\/reply(?:\s|=)/u.test(text.trim());
      if (hasReplyArgs || text.trim() === "/help") {
        host.write("/reply  Show the latest turn's final answer here without sending a prompt.");
        if (hasReplyArgs) { host.write("usage: /reply"); continue; }
      }
      if (text.trim() === "/help") {
        host.write("/help  /status  /changes  /usage  /new  /quit; approvals require exactly allow or deny for one tool call.");
        continue;
      }
      if (text.trim() === "/status") {
        host.write(`session: ${session.id}\nproject: ${session.cwd}\nmodel: ${session.model.providerId}/${session.model.modelId}`);
        continue;
      }
      if (/^\/changes(?:\s|=|$)/u.test(text.trim())) {
        if (text.trim() !== "/changes") host.write("usage: /changes");
        else {
          try { for (const line of await chatChanges(session, deps)) host.write(line); }
          catch { host.write("changes unavailable: could not read the session journal"); }
        }
        continue;
      }
      if (/^\/usage(?:\s|=|$)/u.test(text.trim())) {
        if (text.trim() !== "/usage") host.write("usage: /usage");
        else {
          try { for (const line of await chatUsage(session, deps)) host.write(line); }
          catch { host.write("usage unavailable: could not read the session journal"); }
        }
        continue;
      }
      if (text.trim() === "/new") {
        session = await create();
        host.write(`chat: session ${session.id}`);
        continue;
      }
      const runHost = host.beginTurn();
      try {
        const result = await runSessionTurn(session, text, { ...deps, runHost });
        exitCode = result.exitCode;
        for (const line of result.lines) host.write(line);
      } finally { host.endTurn(); }
    }
    return { exitCode, lines: [`chat closed: session ${session.id}`, ...chatResumeLines(session, deps)] };
  } catch (error) {
    return { exitCode: 1, lines: [`agent chat: ${error instanceof Error ? error.message : String(error)}`] };
  }
}
