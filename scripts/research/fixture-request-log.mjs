import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Concurrent HTTP requests can each take more than one write to append a record.
// An append failure leaves the log unusable for further evidence in this fixture.
export function createFixtureRequestWriter(evidence) {
  const file = join(evidence, 'requests.jsonl');
  let pending = Promise.resolve();
  return record => {
    const line = JSON.stringify(record) + '\n';
    pending = pending.then(() => appendFile(file, line));
    return pending;
  };
}

// A poll can overlap an append. Only the newline commits a complete record.
export async function readFixtureRequests(evidence) {
  let text;
  try { text = await readFile(join(evidence, 'requests.jsonl'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const complete = text.slice(0, text.lastIndexOf('\n') + 1);
  return complete.split('\n').filter(Boolean).map(line => JSON.parse(line));
}
