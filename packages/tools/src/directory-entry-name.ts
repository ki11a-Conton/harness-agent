import { isUtf8 } from "node:buffer";
import type { OpenDirOptions } from "node:fs";

export const byteDirectoryOptions = { withFileTypes: true, encoding: "buffer" } as const;
// Node also accepts "buffer" for opendir. Its type declarations only list
// text encodings there. Keep the compatibility cast at the API boundary.
export const byteOpenDirOptions = { encoding: "buffer" } as unknown as OpenDirOptions;

export function directoryEntryName(raw: Buffer | string): string | undefined {
  if (typeof raw === "string") return raw;
  // Never publish a replacement character for a different native filename.
  return isUtf8(raw) ? raw.toString("utf8") : undefined;
}
