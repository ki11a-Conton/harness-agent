const terminalControls = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;
const escapeControl = (ch: string): string => `\\u{${ch.codePointAt(0)!.toString(16)}}`;

/** Render human-readable text without letting provider/session data control
 * the terminal. Preserve code indentation and emoji sequences. Never apply
 * this display transform to stored messages, model input or tool arguments. */
export function terminalText(text: string): string {
  return text.replaceAll("\r\n", "\n").replace(terminalControls,
    ch => ch === "\n" || ch === "\t" ? ch : escapeControl(ch));
}

/** Display identifiers and paths on a single line; unlike prose, tabs and
 * newlines may not alter the surrounding receipt layout. */
export function terminalInlineText(text: string): string {
  return text.replace(terminalControls, escapeControl);
}

/** JSON quoting alone leaves C1 controls, bidi and Unicode line separators
 * untouched. Escape only the resulting display, never the approval object. */
export function terminalJson(value: unknown): string {
  return terminalInlineText(JSON.stringify(value) ?? "undefined");
}
