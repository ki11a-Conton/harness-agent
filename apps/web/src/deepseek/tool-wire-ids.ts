import type { Message, ToolCallId } from "@ar/contracts";

/** Chat nodes are keyed by call id across a whole session. Providers only owe
 * uniqueness within one assistant batch. Give later occurrences a browser key
 * in append order (including fork seeds); never rename an earlier occurrence
 * or change provider history, even if a later id looks like one of our keys. */
export function webToolMessages(source: readonly Message[]) {
  const used = new Set<string>();
  let suffix = 1;
  const latest = new Map<string, { turnId: Message["turnId"]; id: ToolCallId }>();
  const messages = source.map(message => {
    if (message.role === "assistant" && message.toolCalls?.length) {
      const toolCalls = message.toolCalls.map(call => {
        let id = call.id;
        if (used.has(id)) {
          do { id = `web-call-${suffix++}` as ToolCallId; } while (used.has(id));
        }
        used.add(id);
        latest.set(call.id, { turnId: message.turnId, id });
        return id === call.id ? call : { ...call, id };
      });
      return { ...message, toolCalls };
    }
    if (message.role === "tool" && message.toolCallId !== undefined) {
      const owner = latest.get(message.toolCallId);
      if (owner && owner.turnId === message.turnId && owner.id !== message.toolCallId) return { ...message, toolCallId: owner.id };
    }
    return message;
  });
  return { messages, latest };
}
