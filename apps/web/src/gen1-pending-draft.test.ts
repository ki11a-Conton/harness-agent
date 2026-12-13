import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const a = "session-alpha", b = "session-bravo";
const prompt = "  explain this\n  without editing  ";
const raw = await readFile(new URL("../public/legacy/app.js", import.meta.url), "utf8");

class Element {
  value = "";
  disabled = false;
  textContent = "";
  style = {};
  dataset = {};
  classList = { toggle() {} };
  children: Element[] = [];
  listeners = new Map<string, () => void>();
  addEventListener(type: string, listener: () => void) { this.listeners.set(type, listener); }
  parent?: Element;
  append(...nodes: Element[]) { for (const child of nodes) child.parent = this; this.children.push(...nodes); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
  appendChild(node: Element) { this.append(node); }
  replaceChildren() { this.children = []; }
  contains() { return false; }
  setAttribute() {}
  removeAttribute() {}
  toggleAttribute() {}
}

// Run the shipped entry, including the real input listener, navigation, SSE
// handshake, history and POST paths. Only the browser and HTTP are simulated.
async function browser(storage = new Map([
  ["harness.web.froms", JSON.stringify([a, b])],
  ["harness.web.activeFrom", a],
  ["harness.web.drafts", JSON.stringify({ [b]: "bravo draft" })],
])) {
  const nodes = new Map<string, Element>();
  function node(id: string) {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id)!;
  }
  const posts: { signal: AbortSignal; body: string; reply: (status: number) => void; abort: () => void }[] = [];
  const globals = {
    document: {
      getElementById: node, createElement: () => new Element(), createElementNS: () => new Element(),
      body: new Element(), documentElement: new Element(), addEventListener() {},
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value) },
    AbortController, setInterval() {}, clearInterval() {}, setTimeout, clearTimeout,
    EventSource: class {
      onmessage?: (event: { data: string }) => void;
      constructor() { queueMicrotask(() => this.onmessage?.({ data: '{"type":"hello"}' })); }
      close() {}
    },
    async fetch(path: string, options: { signal: AbortSignal; body: string }) {
      if (path === "/api/sessions" || path.startsWith("/api/history?")) return Response.json({});
      if (path !== "/api/messages") throw new Error(path);
      // Separate navigation's abort signal from settlement so both races are deterministic.
      return new Promise<Response>((resolve, reject) => posts.push({
        signal: options.signal, body: options.body,
        reply: (status) => resolve(Response.json({ ok: status === 200 }, { status })),
        abort: () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      }));
    },
  };
  const app = runInNewContext(raw.replace(/void init\(\);\s*$/, "({ ready: init(), switchSession, sendMessage });"), globals) as {
    ready: Promise<void>; switchSession(from: string): Promise<void>; sendMessage(): Promise<void>;
  };
  await app.ready;
  const input = node("input");
  function type(value: string) { input.value = value; input.listeners.get("input")!(); }
  function send(message = prompt) { type(message); return app.sendMessage(); }
  return { storage, posts, node, input, type, send, navigate: app.switchSession,
    drafts: () => JSON.parse(storage.get("harness.web.drafts")!) };
}

it("keeps the public and legacy Web entries identical", async () => {
  expect(await readFile(new URL("../public/app.js", import.meta.url), "utf8")).toBe(raw);
});

it("restores an interrupted send only in its owning session without replay", async () => {
  const web = await browser();
  const pending = web.send();
  expect(JSON.parse(web.posts[0]!.body)).toEqual({ from: a, text: prompt.trim() });
  await web.navigate(b);
  expect(web.posts[0]!.signal.aborted).toBe(true);
  web.posts[0]!.abort();
  await pending;
  expect(web.input.value).toBe("bravo draft");
  expect(web.node("message-list").children).toHaveLength(0);
  expect(web.drafts()).toEqual({ [a]: prompt, [b]: "bravo draft" });
  await web.navigate(a);
  expect(web.input.value).toBe(prompt);
  expect(web.node("send-btn").disabled).toBe(false);
  expect(web.node("message-list").children[0]?.textContent).toContain("未确认");
  expect(web.posts).toHaveLength(1);
});

it("keeps a newer draft editable and the interrupted prompt recoverable on return", async () => {
  const web = await browser();
  const pending = web.send();
  web.type("next message");
  await web.navigate(b);
  web.posts[0]!.abort();
  await pending;
  await web.navigate(a);
  expect(web.input.value).toBe("next message");
  expect(web.drafts()[a]).toBe("next message");
  expect(web.node("message-list").children[0]?.children.some((n) => n.textContent === prompt)).toBe(true);
  expect(web.posts).toHaveLength(1);
  const next = web.send("next message");
  web.posts[1]!.reply(200);
  await next;
  expect(web.input.value).toBe("");
  expect(web.node("message-list").children.filter((n) => n.textContent.includes("未确认"))).toHaveLength(1);
  const reloaded = await browser(new Map(web.storage));
  expect(reloaded.input.value).toBe("");
  const notice = reloaded.node("message-list").children[0]!;
  expect(notice.children.some((n) => n.textContent === prompt)).toBe(true);
  notice.children.find((n) => n.textContent === "忽略")!.listeners.get("click")!();
  await reloaded.navigate(b);
  await reloaded.navigate(a);
  expect(reloaded.node("message-list").children).toHaveLength(0);
  expect(reloaded.posts).toHaveLength(0);
});

it("recovers a late rejection after switching away and immediately back", async () => {
  const web = await browser();
  const pending = web.send();
  await web.navigate(b);
  await web.navigate(a);
  expect(web.input.value).toBe("");
  web.posts[0]!.reply(400);
  await pending;
  expect(web.input.value).toBe(prompt);
  expect(web.posts).toHaveLength(1);
});

it.each(["", "new draft", prompt])("does not restore an accepted POST or clear a newer draft (%j)", async (newer) => {
  const web = await browser();
  const pending = web.send();
  web.type(newer);
  await web.navigate(b);
  web.posts[0]!.reply(200);
  await pending;
  await web.navigate(a);
  expect(web.input.value).toBe(newer);
  expect(web.node("message-list").children).toHaveLength(0);
  expect(web.posts).toHaveLength(1);
});

it("recovers on reload before the POST settles, without making another request", async () => {
  const web = await browser();
  const pending = web.send();
  const reloaded = await browser(new Map(web.storage));
  web.posts[0]!.abort();
  await pending;
  expect(reloaded.input.value).toBe(prompt);
  expect(reloaded.posts).toHaveLength(0);
});

it("warns on a lost response but distinguishes a definite rejection in the active view", async () => {
  const web = await browser();
  const pending = web.send();
  web.posts[0]!.abort();
  await pending;
  expect(web.input.value).toBe(prompt);
  expect(web.node("message-list").children[0]?.textContent).toContain("未确认");
  const retry = web.send();
  web.posts[1]!.reply(400);
  await retry;
  expect(web.input.value).toBe(prompt);
  expect(web.node("message-list").children.at(-1)?.textContent).toContain("发送失败");
  expect(web.posts).toHaveLength(2);
});

it.each([400, 408, 503])("retains a failed POST alongside a newer draft across navigation (HTTP %i)", async (status) => {
  const web = await browser();
  const pending = web.send();
  web.type("newer message");
  web.posts[0]!.reply(status);
  await pending;
  await web.navigate(b);
  await web.navigate(a);
  expect(web.input.value).toBe("newer message");
  const notice = web.node("message-list").children[0]!;
  expect(notice.textContent).toContain(status === 400 ? "发送失败" : "未确认");
  expect(notice.children.some((n) => n.textContent === prompt)).toBe(true);
  expect(web.posts).toHaveLength(1);
});
