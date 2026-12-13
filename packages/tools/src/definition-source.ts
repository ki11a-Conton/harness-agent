import { lstat, realpath } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import { isNodeErrorCode } from "@ar/contracts";
import ignore from "ignore";
import { readIndexedSource } from "./indexed-source-reader.js";
import { LOCAL_JS_DEFINITION_MAX_BYTES } from "./local-js-definition.js";
import type { GuardedReadContext } from "./secondary-read.js";
import { ignored, inheritIgnoreLayers, skipped, type IgnoreLayer } from "./syntax-scope.js";

/** A single lookup has no persistent cache. Only a genuinely absent candidate
 * can be skipped; denied, ignored or unstable alternatives invalidate the result. */
export function definitionReader(context: GuardedReadContext) {
  const root = resolve(context.cwd), signal = context.signal;
  const directories = new Map<string, IgnoreLayer[]>();
  let realRoot: string | undefined;
  const unavailable = () => new Error("definition source unavailable");

  async function authorize(path: string) {
    signal.throwIfAborted();
    if (!await context.canReadFile?.(path)) throw unavailable();
    signal.throwIfAborted();
  }
  async function read(path: string, maxBytes: number, requireAbsence = false) {
    const file = join(root, path);
    try {
      if (!(await lstat(file)).isFile() || requireAbsence) throw unavailable();
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) return undefined;
      throw error;
    }
    realRoot ??= await realpath(root);
    return readIndexedSource(file, { root, realRoot, signal, maxBytes, encoding: "utf8", strictUtf8: true });
  }

  return async (file: string) => {
    const parts = file.split("/");
    if (parts.length > 32 || /[\\:\x00-\x1f\u2028\u2029\p{Surrogate}]/u.test(file) ||
        parts.some(p => !p || p === "." || p === ".." || skipped.has(p.toLowerCase()))) throw unavailable();
    await authorize(file);
    let rules: IgnoreLayer[] = [];
    for (let i = 0; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const cached = directories.get(dir);
      if (cached) { rules = cached; continue; }
      const absolute = join(root, dir);
      if (directories.size >= 32 || (dir && ignored(absolute, true, rules))) throw unavailable();
      if (dir) {
        try {
          if (!(await lstat(absolute)).isDirectory()) throw unavailable();
        } catch (error) {
          if (isNodeErrorCode(error, "ENOENT")) return undefined;
          throw error;
        }
      }
      const ignoreFile = dir ? dir + "/.gitignore" : ".gitignore";
      await authorize(ignoreFile);
      const contents = await read(ignoreFile, 64 * 1024);
      rules = inheritIgnoreLayers(absolute, rules);
      if (contents !== undefined) rules.push({ base: absolute, matcher: ignore().add(contents) });
      directories.set(dir, rules);
    }
    if (ignored(join(root, file), false, rules)) throw unavailable();
    // The exact extensionless spelling is checked only for absence. An
    // existing entry prevents substitution without reading its contents.
    return read(file, LOCAL_JS_DEFINITION_MAX_BYTES, !posix.extname(file));
  };
}
