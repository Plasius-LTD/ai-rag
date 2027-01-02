import { expect, it } from "vitest";
import { createConversationMemory, type ConversationRecordStore, type ConversationExchange } from "../src/conversation-memory.js";

function fixture() {
  const records = new Map<string, { value: unknown; etag: string; digest: string }>();
  let serial = 0;
  let afterCas: (() => void) | undefined;
  const wrap = (value: unknown) => ({ value: structuredClone(value), etag: String(++serial), digest: JSON.stringify(value) });
  const store: ConversationRecordStore = {
    async read(id) { return structuredClone(records.get(id) ?? null); },
    async create(id, value) {
      const old = records.get(id);
      if (old) { if (JSON.stringify(value) !== JSON.stringify(old.value)) throw Error("collision"); return structuredClone(old); }
      const result = wrap(value); records.set(id, result); return structuredClone(result);
    },
    async compareAndSwap(id, etag, value) {
      if ((records.get(id)?.etag ?? null) !== etag) return null;
      const result = wrap(value); records.set(id, result);
      if (afterCas) { const hook = afterCas; afterCas = undefined; hook(); }
      return structuredClone(result);
    },
  };
  const identity = { worldId: "world-1", actorId: "companion-1", participantId: "character-1" };
  const memory = () => createConversationMemory({ store, identity, policy: { version: "extract-1", excerptChars: 100 }, timeoutMs: 3000 });
  return { memory, records, store, identity, loseAck: () => { afterCas = () => { throw Error("lost acknowledgement"); }; } };
}
const exchange = (n: number): ConversationExchange => ({ turnId: `turn-${n}`, conversationId: "conversation-1", at: "2026-01-01T00:00:00.000Z", inputMethod: "text", userText: `Invented player statement ${n}.`, responseText: `Invented generated reply ${n}.`, responseState: "generated" });

it("preserves >128 messages, exact sources and rebuilds after losing the process cache", async () => {
  const f = fixture();
  for (let n = 0; n < 150; n++) await f.memory().append(1, exchange(n));
  const snapshot = await f.memory().snapshot();
  expect(snapshot.sequence).toBe(150);
  const start = await f.memory().beginRebuild("rebuild-1");
  expect(start.processed).toBe(0);
  let step;
  do { step = await f.memory().rebuildPage("rebuild-1", 17); } while (!step.published);
  expect(step.processed).toBe(150);
  const recalled = await f.memory().recall("statement 0", { maxScan: 200, maxResults: 10 });
  expect(recalled.memories.some((m) => m.turnId === "turn-0")).toBe(true);
  const source = await f.memory().readExchange(1, "turn-0");
  expect(source?.exchange).toEqual(exchange(0));
  expect(recalled.memories.every((m) => m.fragments.every((part) => part.sourceDigest && part.length > 0))).toBe(true);
});
it("makes concurrent append and old retries idempotent, preserving every ordered exchange", async () => {
  const f = fixture();
  await Promise.all([f.memory().append(1, exchange(1)), f.memory().append(1, exchange(2))]);
  const first = await f.memory().append(1, exchange(1));
  expect(first.sequence).toBeGreaterThan(0);
  expect((await f.memory().snapshot()).sequence).toBe(2);
  await expect(f.memory().append(1, { ...exchange(1), userText: "changed" })).rejects.toThrow();
});
it("finishes a committed pending append after a lost acknowledgement", async () => {
  const f = fixture();
  await f.memory().snapshot(); f.loseAck();
  await expect(f.memory().append(1, exchange(1))).rejects.toThrow();
  await f.memory().append(1, exchange(1));
  expect((await f.memory().snapshot()).sequence).toBe(1);
});
it("keeps a pinned rebuild stable while new sources append and includes the uncovered recall tail", async () => {
  const f = fixture();
  await f.memory().append(1, exchange(1));
  await f.memory().beginRebuild("build");
  await f.memory().append(1, exchange(2));
  expect((await f.memory().rebuildPage("build", 10)).published).toBe(true);
  const recalled = await f.memory().recall("statement", { maxScan: 10, maxResults: 10 });
  expect(recalled.memories.map((m) => m.turnId).sort()).toEqual(["turn-1", "turn-2"]);
  expect(recalled.projectionSequence).toBe(1);
});
it("does not publish a partial or corrupt rebuild over a good projection", async () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) await f.memory().append(1, exchange(i));
  await f.memory().beginRebuild("good"); await f.memory().rebuildPage("good", 5);
  await f.memory().append(1, exchange(4));
  await f.memory().beginRebuild("bad");
  expect((await f.memory().rebuildPage("bad", 1)).published).toBe(false);
  const source = f.records.get("s-1-turn-0")!; (source.value as any).exchange.userText = "corrupted"; source.digest = "corrupt";
  await expect(f.memory().rebuildPage("bad", 5)).rejects.toThrow();
  expect((f.records.get("head")!.value as any).projection.snapshot.sequence).toBe(3);
});
it("fences forget, late writes and old rebuilds without resurrecting old sources", async () => {
  const f = fixture();
  await f.memory().append(1, exchange(1)); await f.memory().beginRebuild("old");
  const forgotten = await f.memory().forget(1);
  expect(forgotten.generation).toBe(2);
  await expect(f.memory().append(1, exchange(2))).rejects.toMatchObject({ code: "stale" });
  await expect(f.memory().rebuildPage("old", 5)).rejects.toMatchObject({ code: "stale" });
  expect(await f.memory().readExchange(1, "turn-1")).toBeNull();
  expect((await f.memory().recall("statement", { maxScan: 10, maxResults: 10 })).memories).toEqual([]);
  await f.memory().append(2, exchange(2));
  expect((await f.memory().snapshot()).sequence).toBe(1);
});
it("keeps statements and generated replies as attributed source extracts, not facts", async () => {
  const f = fixture();
  await f.memory().append(1, { ...exchange(1), userText: "Correction: I prefer the invented blue colour.", responseText: "I generated a statement, not a verified effect." });
  const result = await f.memory().recall("blue", { maxScan: 10, maxResults: 5 });
  const memory = result.memories[0]!;
  expect(memory.fragments[0]?.classification).toBe("participant-statement");
  expect(memory.fragments[1]?.classification).toBe("generated-response");
  const source = await f.memory().readExchange(1, "turn-1");
  for (const part of memory.fragments) expect(source!.exchange[part.field].slice(part.start, part.start + part.length)).toBe(part.text);
});
it("reports bounded recall as partial, validates authority/limits and cancellation", async () => {
  const f = fixture();
  for (let n = 0; n < 3; n++) await f.memory().append(1, exchange(n));
  expect((await f.memory().recall("statement", { maxScan: 1, maxResults: 1 })).partial).toBe(true);
  await expect(f.memory().append(1, { ...exchange(4), turnId: "../escape" })).rejects.toMatchObject({ code: "invalid" });
  await expect(f.memory().rebuildPage("none", 0)).rejects.toMatchObject({ code: "invalid" });
  const other = createConversationMemory({ store: f.store, identity: { ...f.identity, actorId: "other" }, policy: { version: "extract-1", excerptChars: 100 } });
  await expect(other.snapshot()).rejects.toMatchObject({ code: "integrity" });
  const abort = new AbortController(); abort.abort();
  await expect(f.memory().snapshot(abort.signal)).rejects.toMatchObject({ code: "aborted" });
});
it("retains received input before generation, then correlates a separate generated event", async () => {
  const f = fixture();
  await f.memory().append(1, { ...exchange(1), requestId: "request-1", responseText: "", responseState: "not-generated" });
  const restarted = f.memory();
  expect((await restarted.readExchange(1, "turn-1"))?.exchange.responseState).toBe("not-generated");
  await restarted.append(1, { ...exchange(2), requestId: "request-1", userText: "" });
  expect((await restarted.snapshot()).sequence).toBe(2);
  expect((await restarted.readExchange(1, "turn-2"))?.exchange.requestId).toBe("request-1");
  await restarted.beginRebuild("input-first"); await restarted.rebuildPage("input-first", 10);
  const recalled = await restarted.recall("invented", { maxScan: 10, maxResults: 10 });
  expect(recalled.memories.every((m) => m.fragments.length === 1)).toBe(true);
  expect(recalled.memories.find((m) => m.turnId === "turn-1")?.fragments[0]?.classification).toBe("participant-statement");
  expect(recalled.memories.find((m) => m.turnId === "turn-2")?.fragments[0]?.classification).toBe("generated-response");
});
it("does not let an old completed rebuild replace newer coverage", async () => {
  const f = fixture();
  await f.memory().append(1, exchange(1)); await f.memory().beginRebuild("old");
  await f.memory().append(1, exchange(2)); await f.memory().beginRebuild("new");
  expect((await f.memory().rebuildPage("new", 10)).published).toBe(true);
  expect((await f.memory().rebuildPage("old", 10)).published).toBe(false);
  expect((f.records.get("head")!.value as any).projection.snapshot.sequence).toBe(2);
});
it("atomically fences projection publication racing an erasure", async () => {
  const f = fixture();
  await f.memory().append(1, exchange(1)); await f.memory().beginRebuild("old");
  const cas = f.store.compareAndSwap;
  let erase = true;
  f.store.compareAndSwap = async (key, etag, value, signal) => {
    if (erase && key === "head" && (value as any).projection) { erase = false; await f.memory().forget(1); }
    return cas(key, etag, value, signal);
  };
  await expect(f.memory().rebuildPage("old", 10)).rejects.toMatchObject({ code: "stale" });
  expect((f.records.get("head")!.value as any).projection).toBeNull();
});
it("stops a cancelled writer before catalog publication, then safely reconciles its orphan", async () => {
  const f = fixture(); const abort = new AbortController();
  const create = f.store.create;
  f.store.create = async (key, value, signal) => {
    const result = await create(key, value, signal);
    if (key.startsWith("n-") && !abort.signal.aborted) abort.abort();
    return result;
  };
  await expect(f.memory().append(1, exchange(1), abort.signal)).rejects.toMatchObject({ code: "aborted" });
  expect((await f.memory().snapshot()).sequence).toBe(0);
  await f.memory().append(1, exchange(1));
  expect((await f.memory().snapshot()).sequence).toBe(1);
});
it("bounds a hung adapter with safe diagnostics", async () => {
  const f = fixture();
  f.store.read = async () => new Promise(() => {});
  const memory = createConversationMemory({ store: f.store, identity: f.identity, policy: { version: "v1", excerptChars: 64 }, timeoutMs: 5 });
  await expect(memory.snapshot()).rejects.toMatchObject({ code: "timeout", message: "Conversation memory operation failed." });
});
it("uses unambiguous projection keys across hyphenated policy and turn IDs", async () => {
  const f = fixture();
  await f.memory().append(1, { ...exchange(1), turnId: "c" });
  await f.memory().append(1, { ...exchange(2), turnId: "b-c" });
  for (const version of ["a-b", "a"]) {
    const memory = createConversationMemory({ store: f.store, identity: f.identity, policy: { version, excerptChars: 100 } });
    await memory.beginRebuild(`build-${version}`);
    expect((await memory.rebuildPage(`build-${version}`, 10)).published).toBe(true);
    expect((await memory.recall("statement", { maxScan: 10, maxResults: 10 })).memories.length).toBe(2);
  }
});
it("refreshes valid receipts committed after the initial head read", async () => {
  for (const operation of ["read", "append"]) {
    const f = fixture(); await f.memory().snapshot();
    const read = f.store.read; let raced = false;
    f.store.read = async (key, signal) => {
      if (!raced && key === "r-1-turn-1") { raced = true; await f.memory().append(1, exchange(1)); }
      return read(key, signal);
    };
    if (operation === "read") expect((await f.memory().readExchange(1, "turn-1"))?.exchange).toEqual(exchange(1));
    else expect((await f.memory().append(1, exchange(1))).sequence).toBe(1);
    expect((await f.memory().snapshot()).sequence).toBe(1);
  }
});
it("fails closed if an established archive loses its authoritative head", async () => {
  const f = fixture();
  await f.memory().append(1, exchange(1));
  const backup = structuredClone(f.records.get("head")!);
  f.records.delete("head");
  await expect(f.memory().snapshot()).rejects.toMatchObject({ code: "integrity" });
  expect(f.records.has("head")).toBe(false);
  f.records.set("head", backup);
  expect((await f.memory().readExchange(1, "turn-1"))?.exchange).toEqual(exchange(1));
});

it("rejects non-cloneable conversation inputs asynchronously without native error details or writes", async () => {
  const f = fixture();
  const malformed = { ...exchange(1), callback: () => "Private fixture marker" };
  const result = f.memory().append(1, malformed);
  await expect(result).rejects.toMatchObject({ code: "invalid", message: "Conversation memory operation failed." });
  expect(f.records.size).toBe(0);
  const pending = exchange(2);
  const accepted = f.memory().append(1, pending);
  await expect(accepted).resolves.toMatchObject({ sequence: 1 });
  expect((await f.memory().readExchange(1, pending.turnId))?.exchange).toEqual(pending);
});
