import { expect, it } from "vitest";
import { ProcessExecutor } from "./executor.js";

it("long command timeout does not stop an ordinary subprocess after one millisecond", async () => {
  const outcome = await new ProcessExecutor().runArgv({
    file: process.execPath, cwd: process.cwd(), timeoutMs: 2_147_483_648,
    args: ["-e", "setTimeout(() => process.stdout.write('finished'), 30)"],
  });
  expect(outcome).toMatchObject({ status: "success", exitCode: 0, stdout: "finished" });
});
