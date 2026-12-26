import { expect, it } from "vitest";
import { terminalInlineText, terminalJson, terminalText } from "./terminal-text.js";

it("escapes line-breaking identifier bytes while preserving ordinary Unicode", () => {
  const input = "普通👩‍💻\r\n\t\u0007\u009b\u202e\u2028";
  expect(terminalInlineText(input)).toBe(String.raw`普通👩‍💻\u{d}\u{a}\u{9}\u{7}\u{9b}\u{202e}\u{2028}`);
  // Existing prose behavior (code indentation, CRLF normalization) is unchanged.
  expect(terminalText(input)).toBe("普通👩‍💻\n\t" + String.raw`\u{7}\u{9b}\u{202e}\u{2028}`);
});

it("escapes nested JSON controls without double-escaping JSON's existing escapes", () => {
  const capability = {
    reason: "line\n\t\"quoted\"\u009b\u202e",
    target: String.raw`literal\u{9b}.txt`,
  };
  expect(terminalJson(capability)).toBe(
    String.raw`{"reason":"line\n\t\"quoted\"\u{9b}\u{202e}","target":"literal\\u{9b}.txt"}`,
  );
  expect(capability.reason).toBe("line\n\t\"quoted\"\u009b\u202e");
  expect(capability.target).toBe(String.raw`literal\u{9b}.txt`);
});
