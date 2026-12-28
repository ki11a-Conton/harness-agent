import { randomUUID } from "node:crypto";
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
  dataset: Record<string, string> = {};
  classList = { toggle() {} };
  children: Element[] = [];
  listeners = new Map<string, () => void>();
  addEventListener(type: string, listener: () => void) { this.listeners.set(type, listener); }
  parent?: Element;
  append(...nodes: Element[]) { for (const child of nodes) child.parent = this; this.children.push(...nodes); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
  appendChild(node: Element) { this.append(node); }
  replaceChildren() { this.children = []; }
  contains(other?: Element): boolean { return this === other || this.children.some((child) => child.contains(other)); }
  focus() {}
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
]), receipts?: Map<string, string>) {
  const nodes = new Map<string, Element>();
  function node(id: string) {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id)!;
  }
  const posts: { signal: AbortSignal; body: string; reply: (status: number) => void; abort: () => void }[] = [];
  const copied: string[] = [];
  const receiptQueries: string[] = [];
  const globals = {
    URLSearchParams, ...(receipts ? { crypto: { randomUUID } } : {}),
    navigator: { clipboard: { async writeText(value: string) { copied.push(value); } } },
    document: {
      getElementById: node, createElement: () => new Element(), createElementNS: () => new Element(),
      body: new Element(), documentElement: new Element(), addEventListener() {},
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null,
      get length() { return storage.size; }, key: (index: number) => [...storage.keys()][index] ?? null,
      removeItem: (key: string) => storage.delete(key),
      setItem: (key: string, value: string) => storage.set(key, value) },
    AbortController, setInterval() {}, clearInterval() {}, setTimeout, clearTimeout,
    EventSource: class {
      onmessage?: (event: { data: string }) => void;
      constructor() { queueMicrotask(() => this.onmessage?.({ data: '{"type":"hello"}' })); }
      close() {}
    },
    async fetch(path: string, options: { signal: AbortSignal; body: string }) {
      if (path === "/api/sessions" || path.startsWith("/api/history?")) return Response.json({});
      if (path.startsWith("/api/message-receipt?")) {
        receiptQueries.push(path);
        const params = new URLSearchParams(path.split("?")[1]);
        return Response.json({ status: receipts?.get(params.get("requestId")!) ?? "unknown" });
      }
      if (path !== "/api/messages") throw new Error(path);
      // Separate navigation's abort signal from settlement so both races are deterministic.
      return new Promise<Response>((resolve, reject) => posts.push({
        signal: options.signal, body: options.body,
        reply: (status) => resolve(Response.json({ ok: status === 200, ...(receipts ? { status: status === 200 ? "accepted" : "unknown" } : {}) }, { status })),
        abort: () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      }));
    },
  };
  const app = runInNewContext(raw.replace(/void init\(\);\s*$/, "({ ready: init(), switchSession, sendMessage, refresh: () => loadHistoryForView(state.view), event: event => dispatch({ type: 'event', event }, state.view) });"), globals) as {
    ready: Promise<void>; switchSession(from: string): Promise<void>; sendMessage(): Promise<void>; refresh(): Promise<void>; event(event: unknown): void;
  };
  await app.ready;
  const input = node("input");
  function type(value: string) { input.value = value; input.listeners.get("input")!(); }
  function send(message = prompt) { type(message); return app.sendMessage(); }
  return { storage, posts, node, input, type, send, submit: app.sendMessage, navigate: app.switchSession, refresh: app.refresh, copied, receiptQueries,
    event: app.event, drafts: () => JSON.parse(storage.get("harness.web.drafts")!) };
}

it("keeps the public and legacy Web entries identical", async () => {
  expect(await readFile(new URL("../public/app.js", import.meta.url), "utf8")).toBe(raw);
});

it("does not announce a finished reply for a provider error accounting event", async () => {
  const web = await browser();
  web.event({ type: "model.started" });
  web.event({ type: "model.completed", payload: { accountingOnly: true, finishReason: "error" } });
  expect(web.node("agent-status").textContent).toBe("正在思考…");
  web.event({ type: "model.completed", payload: { finishReason: "stop" } });
  expect(web.node("agent-status").textContent).toBe("模型响应已完成");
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

it("never overwrites a later composition from an old rejected message's edit button", async () => {
  const web = await browser();
  const pending = web.send();
  web.posts[0]!.reply(400);
  await pending;
  const row = web.node("message-list").children[0]!;
  const retry = row.children.find((node) => node.textContent === "重新编辑")!;
  web.type("a new unsent message");
  retry.listeners.get("click")!();
  retry.listeners.get("click")!();
  expect(web.input.value).toBe("a new unsent message");
  expect(web.drafts()[a]).toBe("a new unsent message");
  const copies = row.children.filter((node) => node.textContent === "复制消息");
  expect(copies).toHaveLength(1);
  await copies[0]!.listeners.get("click")!();
  expect(web.copied).toEqual([prompt]);
  web.type("");
  retry.listeners.get("click")!();
  expect(web.input.value).toBe(prompt);
  expect(web.drafts()[a]).toBe(prompt);
  expect(web.posts).toHaveLength(1);
});

it.each(["abort", 408, 503] as const)("keeps the delivery warning through repeated reloads after restoring the composer (%s)", async (status) => {
  const web = await browser();
  const pending = web.send();
  if (status === "abort") web.posts[0]!.abort();
  else web.posts[0]!.reply(status);
  await pending;
  expect(web.input.value).toBe(prompt);
  const first = await browser(new Map(web.storage));
  expect(first.input.value).toBe(prompt);
  expect(first.node("message-list").children[0]?.textContent).toContain("未确认");
  first.type("later text");
  const second = await browser(new Map(first.storage));
  expect(second.input.value).toBe("later text");
  const list = second.node("message-list");
  expect(list.children[0]?.textContent).toContain("未确认");
  expect(list.children[0]?.children.some((node) => node.textContent === prompt)).toBe(true);
  list.children[0]!.children.find((node) => node.textContent === "忽略")!.listeners.get("click")!();
  expect(list.children).toHaveLength(0);
  const afterDismiss = await browser(new Map(second.storage));
  expect(afterDismiss.input.value).toBe("later text");
  expect(afterDismiss.node("message-list").children).toHaveLength(0);
  expect([web, first, second, afterDismiss].map((page) => page.posts.length)).toEqual([1, 0, 0, 0]);
});

it("recreates a detached warning on history refresh, without duplicates or stale dismissals", async () => {
  const web = await browser();
  const pending = web.send();
  web.type("later text");
  web.posts[0]!.abort();
  await pending;
  const list = web.node("message-list");
  const staleDismiss = list.children[0]!.children.find((node) => node.textContent === "忽略")!;
  await web.refresh();
  expect(list.children).toHaveLength(1);
  list.replaceChildren();
  await web.refresh();
  expect(list.children).toHaveLength(1);
  staleDismiss.listeners.get("click")!();
  const reloaded = await browser(new Map(web.storage));
  expect(reloaded.input.value).toBe("later text");
  expect(reloaded.node("message-list").children[0]?.textContent).toContain("未确认");
  expect(reloaded.posts).toHaveLength(0);
});

it("does not revive an unconfirmed prompt after the user clears the restored draft and sends another message", async () => {
  const web = await browser();
  const pending = web.send();
  web.posts[0]!.reply(503);
  await pending;
  web.type("");
  await web.navigate(b);
  await web.navigate(a);
  expect(web.input.value).toBe("");
  const another = web.send("ordinary message");
  web.posts[1]!.reply(200);
  await another;
  const reloaded = await browser(new Map(web.storage));
  expect(reloaded.input.value).toBe("");
  const notices = reloaded.node("message-list").children;
  expect(notices).toHaveLength(1);
  expect(notices[0]?.children.some((node) => node.textContent === prompt)).toBe(true);
  expect(reloaded.posts).toHaveLength(0);
});


it("checks a saved request ID after reload, then removes only its accepted warning without replay", async () => {
  const statuses = new Map<string, string>();
  const web = await browser(undefined, statuses);
  const send = web.send();
  const requestId = JSON.parse(web.posts[0]!.body).requestId;
  expect(requestId).toMatch(/^\d{13}\./);
  web.posts[0]!.reply(202);
  await send;
  expect(web.node("message-list").children[0]?.textContent).toContain("未确认");
  expect(web.input.value).toBe("");
  web.type("new untouched draft");
  statuses.set(requestId, "accepted");
  const reloaded = await browser(new Map(web.storage), statuses);
  await expect.poll(() => reloaded.node("message-list").children.some(n => n.textContent.includes("未确认"))).toBe(false);
  expect(reloaded.receiptQueries[0]).toContain(requestId);
  expect(reloaded.input.value).toBe("new untouched draft");
  expect(reloaded.drafts()[a]).toBe("new untouched draft");
  expect(reloaded.posts).toHaveLength(0);
});

it("keeps an unknown receipt across reloads and gives intentional duplicate text a new ID", async () => {
  const statuses = new Map<string, string>();
  const web = await browser(undefined, statuses);
  const send = web.send();
  web.posts[0]!.abort(); await send;
  const reloaded = await browser(new Map(web.storage), statuses);
  expect(reloaded.node("message-list").children[0]?.textContent).toContain("未确认");
  expect(reloaded.posts).toHaveLength(0);
  const retry = reloaded.send(prompt);
  expect(JSON.parse(reloaded.posts[0]!.body).requestId).not.toBe(JSON.parse(web.posts[0]!.body).requestId);
  reloaded.posts[0]!.reply(200); await retry;
  expect(reloaded.node("message-list").children.some(n => n.textContent.includes("未确认"))).toBe(true);
});

it("keeps another tab's interrupted send and newer draft when a stale tab sends in a different session", async () => {
  const statuses = new Map<string, string>();
  const first = await browser(undefined, statuses);
  const second = await browser(first.storage, statuses);
  await second.navigate(b);
  const lost = first.send();
  first.posts[0]!.abort();
  await lost;
  first.type("first tab draft");
  const sent = second.send("second tab message");
  second.posts[0]!.reply(200);
  await sent;
  const reloaded = await browser(first.storage, statuses);
  await reloaded.navigate(a);
  expect(reloaded.receiptQueries).toHaveLength(1);
  expect(reloaded.receiptQueries[0]).toContain(JSON.parse(first.posts[0]!.body).requestId);
  expect(reloaded.input.value).toBe("first tab draft");
  expect(reloaded.node("message-list").children[0]?.textContent).toContain("未确认");
  expect(reloaded.posts).toHaveLength(0);
});

it("removes only the accepted ID when stale tabs send identical text to the same session", async () => {
  const statuses = new Map<string, string>();
  const first = await browser(undefined, statuses);
  const second = await browser(first.storage, statuses);
  const sent = first.send(), lost = second.send();
  second.posts[0]!.abort();
  await lost;
  first.posts[0]!.reply(200);
  await sent;
  const reloaded = await browser(first.storage, statuses);
  expect(reloaded.receiptQueries).toHaveLength(1);
  expect(reloaded.receiptQueries[0]).toContain(JSON.parse(second.posts[0]!.body).requestId);
  expect(reloaded.posts).toHaveLength(0);
});

it("never resurrects a dismissed receipt from a stale tab's later write", async () => {
  const statuses = new Map<string, string>();
  const first = await browser(undefined, statuses);
  const lost = first.send();
  first.posts[0]!.abort();
  await lost;
  const second = await browser(first.storage, statuses);
  const notice = first.node("message-list").children[0]!;
  notice.children.find((node) => node.textContent === "忽略")!.listeners.get("click")!();
  const next = second.send("another message");
  second.posts[0]!.reply(200);
  await next;
  const reloaded = await browser(first.storage, statuses);
  expect(reloaded.receiptQueries).toHaveLength(0);
  expect(reloaded.node("message-list").children).toHaveLength(0);
  expect(reloaded.posts).toHaveLength(0);
});

it("retains the first uncertainty after a retry with identical text is rejected on a client without request IDs", async () => {
  const web = await browser();
  const lost = web.send();
  web.posts[0]!.abort();
  await lost;
  const retry = web.send();
  web.posts[1]!.reply(400);
  await retry;
  web.type("");
  const reloaded = await browser(web.storage);
  expect(reloaded.input.value).toBe("");
  expect(reloaded.node("message-list").children[0]?.textContent).toContain("未确认");
  expect(reloaded.posts).toHaveLength(0);
});

it("can confirm one pre-upgrade grouped receipt without losing a matching prompt or another session", async () => {
  const statuses = new Map<string, string>();
  const one = Date.now() + "." + randomUUID(), two = Date.now() + "." + randomUUID();
  const first = await browser(undefined, statuses);
  first.storage.set("harness.web.unconfirmed", JSON.stringify({
    [a]: [{ text: prompt, requestId: one }, { text: prompt, requestId: two }],
    [b]: [{ text: "pre-upgrade text", copyOnly: true }],
  }));
  statuses.set(one, "accepted");
  const afterUpgrade = await browser(first.storage, statuses);
  await expect.poll(() => afterUpgrade.node("message-list").children.length).toBe(1);
  const reloaded = await browser(first.storage, statuses);
  expect(reloaded.receiptQueries).toHaveLength(1);
  expect(reloaded.receiptQueries[0]).toContain(two);
  await reloaded.navigate(b);
  expect(reloaded.input.value).toBe("bravo draft");
  expect(reloaded.node("message-list").children[0]?.children.some(node => node.textContent === "pre-upgrade text")).toBe(true);
  expect(reloaded.posts).toHaveLength(0);
});

it("can still open an interrupted local-only send after a stale tab replaces the sidebar cache", async () => {
  const statuses = new Map<string, string>();
  const first = await browser(undefined, statuses);
  const lost = first.send();
  first.posts[0]!.abort();
  await lost;
  first.storage.set("harness.web.froms", JSON.stringify([b]));
  first.storage.set("harness.web.activeFrom", b);
  const reloaded = await browser(first.storage, statuses);
  expect(reloaded.node("session-list").children.map(node => node.dataset.from)).toContain(a);
  await reloaded.navigate(a);
  expect(reloaded.node("message-list").children[0]?.textContent).toContain("未确认");
  expect(reloaded.posts).toHaveLength(0);
});

it("clears only the submitted draft when another tab has since edited the same conversation", async () => {
  const statuses = new Map<string, string>();
  const first = await browser(undefined, statuses);
  first.type(prompt);
  const second = await browser(first.storage, statuses);
  second.type("replacement in the same conversation");
  const sent = first.submit(); // No input event in the stale tab before clicking Send.
  first.posts[0]!.reply(200);
  await sent;
  expect(first.input.value).toBe("");
  await first.navigate(b);
  const reloaded = await browser(second.storage, statuses);
  await reloaded.navigate(a);
  expect(reloaded.input.value).toBe("replacement in the same conversation");
  expect(reloaded.node("message-list").children).toHaveLength(0);
  expect([first, second, reloaded].map(page => page.posts.length)).toEqual([1, 0, 0]);
});

it.each(["rejected", "rejected after switching", "interrupted without IDs"])(
  "keeps another tab's newer same-session draft when the earlier POST is %s", async scenario => {
    const statuses = scenario === "interrupted without IDs" ? undefined : new Map<string, string>();
    const first = await browser(undefined, statuses);
    const second = await browser(first.storage, statuses);
    const sent = first.send();
    second.type("keep this later draft");
    if (scenario === "rejected after switching") await first.navigate(b);
    if (statuses) first.posts[0]!.reply(400);
    else first.posts[0]!.abort();
    await sent;
    const reloaded = await browser(first.storage, statuses);
    await reloaded.navigate(a);
    expect(reloaded.input.value).toBe("keep this later draft");
    const [notice] = reloaded.node("message-list").children;
    expect(notice?.textContent).toContain(statuses ? "发送失败" : "未确认");
    expect(notice?.children.some(node => node.textContent === prompt)).toBe(true);
    expect(reloaded.receiptQueries).toHaveLength(0);
    expect([first, second, reloaded].map(page => page.posts.length)).toEqual([1, 0, 0]);
  },
);

it("retains a pending send on refresh when storage has room for one copy but not two", async () => {
  const statuses = new Map<string, string>();
  const first = await browser(undefined, statuses);
  const set = first.storage.set.bind(first.storage);
  first.storage.set = (key, value) => {
    if (key.startsWith("harness.web.unconfirmed:") && first.drafts()[a]) throw new Error("QuotaExceededError");
    return set(key, value);
  };
  const sent = first.send();
  const reloaded = await browser(first.storage, statuses);
  first.posts[0]!.abort();
  await sent;
  expect(reloaded.input.value).toBe("");
  expect(reloaded.receiptQueries[0]).toContain(JSON.parse(first.posts[0]!.body).requestId);
  expect(reloaded.node("message-list").children[0]?.children.some(node => node.textContent === prompt)).toBe(true);
  expect(reloaded.posts).toHaveLength(0);
});

it("offers a copy instead of replacing a newer shared draft from a stale rejection's Edit button", async () => {
  const first = await browser();
  const second = await browser(first.storage);
  const sent = first.send();
  first.posts[0]!.reply(400);
  await sent;
  first.type("");
  second.type("new draft elsewhere");
  const row = first.node("message-list").children[0]!;
  row.children.find(node => node.textContent === "重新编辑")!.listeners.get("click")!();
  expect(first.input.value).toBe("");
  expect(first.drafts()[a]).toBe("new draft elsewhere");
  await row.children.find(node => node.textContent === "复制消息")!.listeners.get("click")!();
  expect(first.copied).toEqual([prompt]);
});

it("restores the saved draft without a POST when even the single recovery record cannot fit", async () => {
  const web = await browser(undefined, new Map());
  const set = web.storage.set.bind(web.storage);
  web.storage.set = (key, value) => {
    if (key.startsWith("harness.web.unconfirmed:")) throw new Error("QuotaExceededError");
    return set(key, value);
  };
  const sent = web.send();
  web.posts[0]?.reply(200);
  await sent;
  expect(web.posts).toHaveLength(0);
  expect(web.input.value).toBe(prompt);
  expect(web.node("message-list").children[0]?.textContent).toContain("未发送");
  const reloaded = await browser(web.storage);
  expect(reloaded.input.value).toBe(prompt);
  expect(reloaded.node("message-list").children).toHaveLength(0);
});

it("does not discard the only saved copy if a rejected POST cannot move back to draft storage", async () => {
  const web = await browser(undefined, new Map());
  const sent = web.send();
  const set = web.storage.set.bind(web.storage);
  web.storage.set = (key, value) => {
    if (key === "harness.web.drafts") throw new Error("QuotaExceededError");
    return set(key, value);
  };
  web.posts[0]!.reply(400);
  await sent;
  const reloaded = await browser(new Map(web.storage), new Map());
  const notice = reloaded.node("message-list").children[0];
  expect(notice?.textContent).toContain("发送失败");
  expect(notice?.children.some(node => node.textContent === prompt)).toBe(true);
  expect(reloaded.posts).toHaveLength(0);
});

it("still sends and recovers in memory when the browser denies storage entirely", async () => {
  const web = await browser(undefined, new Map());
  web.storage.get = web.storage.set = () => { throw new Error("Storage disabled"); };
  const sent = web.send();
  web.posts[0]!.abort();
  await sent;
  expect(web.node("message-list").children.some(node => node.textContent.includes("无法保存"))).toBe(true);
  await web.navigate(b);
  await web.navigate(a);
  expect(web.node("message-list").children[0]?.children.some(node => node.textContent === prompt)).toBe(true);
  expect(web.posts).toHaveLength(1);
});

it("does not write back a restored matching draft on navigation after a different tab edits it", async () => {
  const first = await browser();
  const second = await browser(first.storage);
  const sent = first.send();
  first.posts[0]!.reply(400);
  await sent;
  first.type("");
  second.type(prompt);
  const row = first.node("message-list").children[0]!;
  row.children.find(node => node.textContent === "重新编辑")!.listeners.get("click")!();
  expect(first.input.value).toBe(prompt);
  second.type("keep this edit");
  await first.navigate(b);
  expect(first.drafts()[a]).toBe("keep this edit");
});

it("keeps the active turn status and stop control in sync across history refreshes", async () => {
  const web = await browser();
  expect(web.node("agent-status").textContent).toBe("就绪");
  web.event({ type: "turn.started", sequence: 1 });
  web.event({ type: "model.started", sequence: 2 });
  await web.refresh();
  expect(web.node("agent-status").textContent).toBe("正在思考…");
  expect(web.node("cancel-btn").disabled).toBe(false);
  web.event({ type: "tool.permission_requested", sequence: 3 });
  await web.refresh();
  expect(web.node("agent-status").textContent).toBe("等待你的审批…");
  web.event({ type: "turn.completed", sequence: 4 });
  await web.refresh();
  expect(web.node("agent-status").textContent).toBe("任务已完成");
  expect(web.node("cancel-btn").disabled).toBe(true);
  await web.navigate(b);
  expect(web.node("agent-status").textContent).toBe("就绪");
  expect(web.node("cancel-btn").disabled).toBe(true);
});
