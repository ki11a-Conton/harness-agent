/** Incremental SSE framing for the provider transport. A message is delimited
 * by a blank line, and its data fields are joined with LF. Network chunks and
 * SSE lines are independent, including a CRLF split between two reads.
 * Non-data fields/comments carry no chat-completion payload.
 */
export class SseEventDecoder {
  // Keep the BOM visible so exactly one leading BOM is consumed below.
  private readonly utf8 = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
  private line = "";
  private data: string[] = [];
  private skipLf = false;
  private started = false;

  // Decode at line boundaries. A malformed later event in the same network
  // chunk must not erase a valid prefix (including a certified completion).
  // null is a decoding error, distinct from a literal U+FFFD in valid UTF-8.
  push(bytes: Uint8Array): Array<string | null> {
    const events: Array<string | null> = [];
    let start = 0;
    for (let i = 0; i < bytes.length; i++) {
      const code = bytes[i]!;
      if (this.skipLf) {
        this.skipLf = false;
        if (code === 10) { start = i + 1; continue; }
      }
      if (code !== 10 && code !== 13) continue;
      this.decodePart(bytes.subarray(start, i), true, events);
      this.skipLf = code === 13;
      start = i + 1;
    }
    if (start < bytes.length) this.decodePart(bytes.subarray(start), false, events);
    return events;
  }

  /** Keep EOF compatibility for a complete final JSON event without a blank line. */
  finish(): Array<string | null> {
    const events: Array<string | null> = [];
    this.decodePart(undefined, true, events);
    this.dispatch(events);
    return events;
  }

  private decodePart(bytes: Uint8Array | undefined, end: boolean, events: Array<string | null>): void {
    try {
      this.line += this.utf8.decode(bytes, { stream: !end });
    } catch {
      this.data = [];
      this.line = "";
      events.push(null);
      return;
    }
    if (!end) return;
    if (!this.started) {
      this.started = true;
      if (this.line.charCodeAt(0) === 0xfeff) this.line = this.line.slice(1);
    }
    this.acceptLine(this.line, events);
    this.line = "";
  }

  private acceptLine(line: string, events: Array<string | null>): void {
    if (!line.length) { this.dispatch(events); return; }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    if (field !== "data") return;
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    this.data.push(value);
  }

  private dispatch(events: Array<string | null>): void {
    if (this.data.length > 0) events.push(this.data.join("\n"));
    this.data = [];
  }
}
