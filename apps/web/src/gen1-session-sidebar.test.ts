import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

async function sidebar(initial: string[] = []) {
  const raw = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const storage = new Map<string, string>([["harness.web.froms", JSON.stringify(initial)]]);
  const sandbox = { localStorage: { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value) } };
  return runInNewContext(raw.replace("void init();", "") + "\n({ mergeKnownSessions, state });", sandbox) as {
    mergeKnownSessions(sessions: unknown[]): boolean;
    state: {
      froms: string[];
      drafts: Map<string, string>;
      unconfirmed: Map<string, { text: string }[]>;
      titles: Map<string, string>;
      activeFrom: string | null;
    };
  };
}

it("recovers persistent backend conversations with an empty browser store", async () => {
  const app = await sidebar();
  expect(app.mergeKnownSessions([{ from: "durable-sender-1", createdAt: 1, firstText: "Fix the tests" }])).toBe(true);
  expect(Array.from(app.state.froms)).toEqual(["durable-sender-1"]);
  expect(app.state.titles.get("durable-sender-1")).toBe("Fix the tests");
  expect(app.mergeKnownSessions([{ from: "durable-sender-1", createdAt: 1, firstText: "Fix the tests" }])).toBe(false);
});

it("keeps unsent local conversations and the selected conversation while bounding the sidebar", async () => {
  const app = await sidebar(["local-unsent-1"]);
  app.state.activeFrom = "durable-sender-0";
  const sessions = Array.from({ length: 70 }, (_, index) => ({ from: `durable-sender-${index}`, createdAt: index }));
  expect(app.mergeKnownSessions([...sessions, { from: "<script>alert(1)</script>" }, { from: 123 }])).toBe(true);
  expect(app.state.froms).toHaveLength(50);
  expect(app.state.froms).toContain("local-unsent-1");
  expect(app.state.froms).toContain("durable-sender-0");
  expect(app.mergeKnownSessions(sessions)).toBe(false);
});

it("retains draft and receipt owners under sidebar pressure without evicting the selected session", async () => {
  const app = await sidebar();
  const sessions = Array.from({ length: 70 }, (_, index) => ({ from: `durable-sender-${index}`, createdAt: index }));
  app.state.activeFrom = "durable-sender-0";
  app.state.drafts.set("durable-sender-1", "newer draft");
  app.state.unconfirmed.set("durable-sender-2", [{ text: "unconfirmed prompt" }]);
  expect(app.mergeKnownSessions(sessions)).toBe(true);
  expect(app.state.froms).toHaveLength(50);
  expect(app.state.froms).toEqual(expect.arrayContaining(["durable-sender-0", "durable-sender-1", "durable-sender-2", "durable-sender-69"]));
  expect(app.mergeKnownSessions(sessions)).toBe(false);
});

it("converges when even the local pending owners outnumber the sidebar slots", async () => {
  const app = await sidebar(["selected-local"]);
  app.state.activeFrom = "selected-local";
  for (let i = 0; i < 55; i++) app.state.unconfirmed.set(`local-sender-${i}`, [{ text: "pending" }]);
  expect(app.mergeKnownSessions([])).toBe(true);
  expect(app.state.froms).toHaveLength(50);
  expect(app.state.froms).toContain("selected-local");
  expect(app.mergeKnownSessions([])).toBe(false);
});
