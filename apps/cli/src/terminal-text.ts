/** Render human-readable text without letting provider/session data control
 * the terminal. Preserve code indentation and emoji sequences. Never apply
 * this display transform to stored messages, model input or tool arguments. */
export function terminalText(text: string): string {
  return text.replaceAll("\r\n", "\n").replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
    ch => ch === "\n" || ch === "\t" ? ch : `\\u{${ch.codePointAt(0)!.toString(16)}}`);
}
