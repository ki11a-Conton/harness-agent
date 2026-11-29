import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const { readFixtureRequests, createFixtureRequestWriter } = await import(
  new URL('../../../scripts/research/fixture-request-log.mjs', import.meta.url).href
) as {
  readFixtureRequests(evidence: string): Promise<unknown[]>;
  createFixtureRequestWriter(evidence: string): (record: unknown) => Promise<void>;
};
let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'fixture-request-log-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('publishes a request only after its complete UTF-8 record and newline arrive', async () => {
  const file = join(root, 'requests.jsonl');
  const first = { call: 1 }, second = { call: 2, text: '账单' };
  expect(await readFixtureRequests(root)).toEqual([]);
  await createFixtureRequestWriter(root)(first);
  const bytes = Buffer.from(JSON.stringify(second));
  const split = bytes.indexOf(Buffer.from('账')) + 1;
  await appendFile(file, bytes.subarray(0, split));
  expect(await readFixtureRequests(root)).toEqual([first]);
  await appendFile(file, bytes.subarray(split));
  expect(await readFixtureRequests(root)).toEqual([first]);
  await appendFile(file, '\n');
  expect(await readFixtureRequests(root)).toEqual([first, second]);
});

it('rejects corrupt completed records and propagates filesystem errors', async () => {
  const file = join(root, 'requests.jsonl');
  await writeFile(file, '{"call":1}\nnot-json\n{"pending"');
  await expect(readFixtureRequests(root)).rejects.toThrow(SyntaxError);
  await rm(file);
  await mkdir(file);
  await expect(readFixtureRequests(root)).rejects.toMatchObject({ code: 'EISDIR' });
});

it('serializes simultaneous multi-chunk requests in arrival order', async () => {
  const write = createFixtureRequestWriter(root);
  const calls = Array.from({ length: 4 }, (_, call) => ({ call, text: String(call).repeat(650_000) }));
  await Promise.all(calls.map(write));
  expect(await readFixtureRequests(root)).toEqual(calls);
});
