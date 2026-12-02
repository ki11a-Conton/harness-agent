import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("retains only the returned hits and context after searching large source files", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "harness-grep-retention-"));
  try {
    for (let i = 0; i < 64; i++) {
      const text = `// preceding line ${i}\nconst value = "LOOKUP_VALUE";\n// following line\n// ` + "x".repeat(383 * 1024);
      await writeFile(join(cwd, i + ".js"), text);
    }
    // An isolated heap separates live search results from Vitest and fixtures.
    const program = `
      import { grepSearchTool } from ${JSON.stringify(new URL("../dist/tools/navigation-tools.js", import.meta.url).href)};
      const cwd = process.argv[1];
      global.gc();
      const before = process.memoryUsage().heapUsed;
      const result = await grepSearchTool.execute({ pattern: "LOOKUP_VALUE", literal: true, contextLines: 1 },
        { cwd, signal: new AbortController().signal });
      global.gc();
      const retained = process.memoryUsage().heapUsed - before;
      if (result.status !== "success") throw new Error(JSON.stringify(result.error));
      console.log(JSON.stringify({ hits: result.output.hits.length, context: result.output.context.length, retained }));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ["--expose-gc", "--input-type=module", "-e", program, cwd],
      { timeout: 30000 });
    const result = JSON.parse(stdout);
    expect(result.hits).toBe(64);
    expect(result.context).toBeGreaterThan(64);
    // The fixture contains ~24 MiB. Allow 8 MiB for ordinary worker/platform variance.
    expect(result.retained).toBeLessThan(8 * 1024 * 1024);
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); }
});

it("assembles a versioned page without retaining an object for every short read", async () => {
  // Simulate legal short reads in the isolated scanner without requiring
  // hundreds of thousands of filesystem operations on each CI platform.
  const program = `
    import assert from "node:assert/strict";
    import { createHash } from "node:crypto";
    import { readWindowFromHandle } from ${JSON.stringify(new URL("../dist/read-window.js", import.meta.url).href)};
    const line = "甲🙂x".repeat(65536);
    const cap = Buffer.byteLength(line);
    const source = Buffer.from(line + "\\r\\nend");
    let position = 0, retained;
    global.gc();
    const before = process.memoryUsage().heapUsed;
    const handle = { async read(buffer, offset, length) {
      if (position === cap) {
        global.gc();
        retained = process.memoryUsage().heapUsed - before;
      }
      const bytesRead = source.copy(buffer, offset, position, position + Math.min(length, 4));
      position += bytesRead;
      return { bytesRead };
    } };
    const page = await readWindowFromHandle(handle, { limit: 1, maxBytes: cap, versioned: true, signal: new AbortController().signal });
    assert.equal(page.content, line);
    assert.equal(page.nextOffset, 2);
    assert.equal(page.sha256, createHash("sha256").update(source).digest("hex"));
    console.log(JSON.stringify(retained));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--expose-gc", "--input-type=module", "-e", program]);
  expect(JSON.parse(stdout)).toBeLessThan(6 * 1024 * 1024);
});
