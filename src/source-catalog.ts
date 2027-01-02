import { ConversationMemoryError } from "./conversation-memory.js";
import type { ConversationRecordStore,StoredConversationRecord,ConversationIdentity,ConversationSnapshot } from "./conversation-memory.js";
export interface CatalogFragment {readonly sourceId:string;readonly sourceDigest:string;readonly field:string;readonly classification:string;readonly start:number;readonly length:number;readonly text:string;readonly truncated:boolean}
export interface Receipt { generation: number; sequence: number; sourceId: string; sourceDigest: string; turnId: string }
interface Node extends Receipt { previous: string | null }
interface Head extends ConversationSnapshot { identity: ConversationIdentity; pending: Receipt | null; projection: Projection | null }
interface Source { identity: ConversationIdentity; generation: number; [field: string]: unknown }
interface Policy { version: string; excerptChars: number }
export interface Build { identity: ConversationIdentity; snapshot: ConversationSnapshot; policy: Policy; cursor: string | null; processed: number }
interface Projection { identity: ConversationIdentity; snapshot: ConversationSnapshot; policy: Policy }
const own = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const id = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v);
const recordId = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,127}$/.test(v);
const fail = (code: ConstructorParameters<typeof ConversationMemoryError>[0]): never => { throw new ConversationMemoryError(code); };
function limit(n: number, min: number, max: number) { if (!integer(n) || n < min || n > max) fail("invalid"); return n; }
function snapshotShape(v: unknown): v is ConversationSnapshot {
  return own(v) && integer(v.generation) && v.generation > 0 && integer(v.sequence) && (v.sequence === 0 ? v.tail === null : recordId(v.tail));
}

/** Internal shared catalogue; format codecs preserve existing archive layouts. */
export function createSourceCatalog<E, M extends {turnId:string;sequence:number;fragments:readonly CatalogFragment[]}>(options: {
 store:ConversationRecordStore;identity:ConversationIdentity;policy:Policy;timeoutMs?:number;maxTextChars?:number;
}, codec:{
 field:string; valid(value:unknown):value is E; eventId(value:E):string;
 fields(value:E):readonly {field:string;classification:string}[];
 text(value:E,field:string):string;
}) {
  // Check cancellation on both sides of every port call, including adapters
  // that finish a write after their signal was aborted. No further work follows.
  async function access<T>(signal: AbortSignal | undefined, invoke: () => Promise<T>) {
    if (signal?.aborted) fail("aborted");
    const result = await invoke();
    if (signal?.aborted) fail("aborted");
    return result;
  }
  const store: ConversationRecordStore = {
    read: (key, signal) => access(signal, () => options.store.read(key, signal)),
    create: (key, value, signal) => access(signal, () => options.store.create(key, value, signal)),
    compareAndSwap: (key, etag, value, signal) => access(signal, () => options.store.compareAndSwap(key, etag, value, signal)),
  };
  const identity = { ...options.identity };
  for (const value of [identity.worldId, identity.actorId, identity.participantId]) if (!id(value)) fail("invalid");
  const policy = { ...options.policy };
  if (!id(policy.version) || policy.version.length > 16) fail("invalid");
  limit(policy.excerptChars, 32, 8192);
  const timeoutMs = limit(options.timeoutMs ?? 10_000, 1, 300_000);
  limit(options.maxTextChars ?? 64 * 1024, 1, 1024 * 1024);
  let anchorChecked = false;
  const sameIdentity = (v: unknown) => own(v) && v.worldId === identity.worldId && v.actorId === identity.actorId && v.participantId === identity.participantId;
  const samePolicy = (v: unknown) => own(v) && v.version === policy.version && v.excerptChars === policy.excerptChars;
  const checked = <T>(record: StoredConversationRecord | null, predicate: (v: unknown) => boolean): T => {
    if (!record || !record.etag || !record.digest || !predicate(record.value)) fail("integrity");
    return record!.value as T;
  };
  const receiptShape = (v: unknown): v is Receipt => own(v) && integer(v.generation) && v.generation > 0 && integer(v.sequence) && v.sequence > 0 && id(v.turnId) && recordId(v.sourceId) && typeof v.sourceDigest === "string" && v.sourceDigest.length > 0;
  const headShape = (v: unknown): v is Head => snapshotShape(v) && own(v) && sameIdentity(v.identity) && (v.pending === null || receiptShape(v.pending) && v.pending.sequence === v.sequence && v.pending.generation === v.generation) && (v.projection === null || projectionShape(v.projection) && v.projection.snapshot.generation === v.generation && v.projection.snapshot.sequence <= v.sequence);
  const sourceShape = (v: unknown): v is Source => own(v) && sameIdentity(v.identity) && integer(v.generation) && v.generation > 0 && codec.valid(v[codec.field]);
  async function run<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (signal?.aborted) return fail("aborted");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let abort: () => void;
    const stop = new Promise<never>((_, reject) => {
      abort = () => { controller.abort(); reject(new ConversationMemoryError("aborted")); };
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => { controller.abort(); reject(new ConversationMemoryError("timeout")); }, timeoutMs);
    });
    try { return await Promise.race([work(controller.signal), stop]); }
    catch (e) { if (e instanceof ConversationMemoryError) throw e; return fail("unavailable"); }
    finally { clearTimeout(timer!); signal?.removeEventListener("abort", abort!); }
  }
  async function head(signal: AbortSignal): Promise<{ value: Head; etag: string }> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const record = await store.read("head", signal);
      if (record) {
        const value = checked<Head>(record, headShape);
        if (!anchorChecked) {
          checked(await store.create("anchor", { identity }, signal), (v) => own(v) && sameIdentity(v.identity));
          anchorChecked = true;
        }
        return { value, etag: record.etag };
      }
      // An established archive whose head disappeared needs recovery from its
      // backed-up/versioned head. Never silently reset its erasure generation.
      if (await store.read("anchor", signal)) fail("integrity");
      const created = await store.compareAndSwap("head", null, { identity, generation: 1, sequence: 0, tail: null, pending: null, projection: null }, signal);
      if (created) {
        const value = checked<Head>(created, headShape);
        checked(await store.create("anchor", { identity }, signal), (v) => own(v) && sameIdentity(v.identity));
        anchorChecked = true;
        return { value, etag: created.etag };
      }
    }
    return fail("contention");
  }
  function snapshot(value: Head): ConversationSnapshot { return { generation: value.generation, sequence: value.sequence, tail: value.tail }; }
  function ensureGeneration(value: ConversationSnapshot, generation: number) { if (value.generation !== generation) fail("stale"); }
  const sourceId = (generation: number, turnId: string) => `s-${generation}-${turnId}`;
  const receiptId = (generation: number, turnId: string) => `r-${generation}-${turnId}`;
  const memoryId = (generation: number, turnId: string) => `m-${generation}-${policy.version.length}-${policy.version}-${turnId}`;
  async function finish(current: { value: Head; etag: string }, signal: AbortSignal) {
    if (!current.value.pending) return;
    // A published pending head is already a committed source. Helpers persist
    // its receipt before allowing any later catalog commit to advance past it.
    await store.create(receiptId(current.value.generation, current.value.pending.turnId), current.value.pending, signal);
    await store.compareAndSwap("head", current.etag, { ...current.value, pending: null }, signal);
  }
  async function loadNode(cursor: string, expected: number, generation: number, signal: AbortSignal) {
    const node = checked<Node>(await store.read(cursor, signal), (v) => receiptShape(v) && own(v) && (v.previous === null || recordId(v.previous)));
    if (node.sequence !== expected || node.generation !== generation || (expected === 1 ? node.previous !== null : !recordId(node.previous)) || node.sourceId !== sourceId(generation, node.turnId)) fail("integrity");
    return node;
  }
  async function loadSource(node: Receipt, signal: AbortSignal) {
    const record = await store.read(node.sourceId, signal);
    const source = checked<Source>(record, sourceShape);
    if (record!.digest !== node.sourceDigest || source.generation !== node.generation || codec.eventId(source[codec.field] as E) !== node.turnId) fail("integrity");
    return source;
  }
  function extract(node: Receipt, source: Source): M {
    const event=source[codec.field] as E;
    const fields=codec.fields(event); if(fields.length>32)fail("invalid");
    return {turnId:node.turnId,sequence:node.sequence,fragments:fields.flatMap(({field,classification})=>{
      if(typeof field!=="string"||field.length>256||typeof classification!=="string"||classification.length>64)fail("invalid");
      const text=codec.text(event,field);if(typeof text!=="string")fail("invalid");
      return text.length ? [{sourceId:node.sourceId,sourceDigest:node.sourceDigest,field,classification,start:0,length:Math.min(policy.excerptChars,text.length),text:text.slice(0,policy.excerptChars),truncated:text.length>policy.excerptChars}] : [];
    })} as unknown as M;
  }
  function memoryShape(value:unknown,node:Node):value is M {
    return own(value)&&value.turnId===node.turnId&&value.sequence===node.sequence&&Array.isArray(value.fragments)&&value.fragments.length<=32&&
      value.fragments.every((f:unknown)=>own(f)&&f.sourceId===node.sourceId&&f.sourceDigest===node.sourceDigest&&typeof f.field==="string"&&typeof f.classification==="string"&&f.start===0&&integer(f.length)&&f.length>0&&f.length<=policy.excerptChars&&typeof f.text==="string"&&f.text.length===f.length&&typeof f.truncated==="boolean");
  }
  const buildShape = (v: unknown): v is Build => own(v) && sameIdentity(v.identity) && snapshotShape(v.snapshot) && samePolicy(v.policy) && integer(v.processed) && v.processed <= v.snapshot.sequence && (v.processed === v.snapshot.sequence ? v.cursor === null : recordId(v.cursor));
  const projectionShape = (v: unknown): v is Projection => own(v) && sameIdentity(v.identity) && snapshotShape(v.snapshot) && own(v.policy) && id(v.policy.version) && integer(v.policy.excerptChars);
  return {
    /** Capture before a conversation/model call; use its generation for append. */
    snapshot(signal?: AbortSignal) { return run(signal, async (s) => snapshot((await head(s)).value)); },
    /** Commit exact sources with bounded CAS contention and helper-completed receipts. */
    append(generation: number, exchange: E, signal?: AbortSignal) {
      return run(signal, async (s): Promise<Receipt> => {
        // run invokes this work before its first await: capture immediately,
        // but reject a malformed non-cloneable input through the public error contract.
        try { exchange=structuredClone(exchange); }
        catch { return fail("invalid"); }
        if (!integer(generation) || generation < 1 || !codec.valid(exchange)) fail("invalid");
        ensureGeneration((await head(s)).value, generation);
        const source = await store.create(sourceId(generation, codec.eventId(exchange)), { identity, generation, [codec.field]: exchange }, s);
        for (let attempt = 0; attempt < 8; attempt++) {
          const current = await head(s); ensureGeneration(current.value, generation);
          if (current.value.pending) { await finish(current, s); continue; }
          // Read the receipt after the stable head. A concurrent commit must
          // invalidate this head's ETag, closing the stale-receipt read race.
          const previous = await store.read(receiptId(generation, codec.eventId(exchange)), s);
          if (previous) {
            const receipt = checked<Receipt>(previous, receiptShape);
            const latest = await head(s); ensureGeneration(latest.value, generation);
            if (receipt.sourceDigest !== source.digest || receipt.sourceId !== sourceId(generation, codec.eventId(exchange)) || receipt.generation !== generation || receipt.turnId !== codec.eventId(exchange) || receipt.sequence > latest.value.sequence) fail("integrity");
            return receipt;
          }
          const sequence = current.value.sequence + 1; if (!Number.isSafeInteger(sequence)) fail("integrity");
          const receipt: Receipt = { generation, sequence, sourceId: sourceId(generation, codec.eventId(exchange)), sourceDigest: source.digest, turnId: codec.eventId(exchange) };
          const nodeId = `n-${generation}-${sequence}-${codec.eventId(exchange)}`;
          await store.create(nodeId, { ...receipt, previous: current.value.tail }, s);
          const committed = await store.compareAndSwap("head", current.etag, { ...current.value, generation, sequence, tail: nodeId, pending: receipt }, s);
          if (!committed) continue;
          await finish({ value: checked<Head>(committed, headShape), etag: committed.etag }, s);
          ensureGeneration((await head(s)).value, generation);
          return receipt;
        }
        return fail("contention");
      });
    },
    /** Read only committed, current-generation original exchanges. */
    readExchange(generation: number, turnId: string, signal?: AbortSignal) {
      return run(signal, async (s) => {
        if (!integer(generation) || !id(turnId)) fail("invalid");
        const current = await head(s); if (current.value.generation !== generation) return null;
        await finish(current, s);
        const record = await store.read(receiptId(generation, turnId), s); if (!record) return null;
        const receipt = checked<Receipt>(record, receiptShape);
        const latest = await head(s); ensureGeneration(latest.value, generation);
        if (receipt.generation !== generation || receipt.turnId !== turnId || receipt.sourceId !== sourceId(generation, turnId) || receipt.sequence > latest.value.sequence) fail("integrity");
        const source = await loadSource(receipt, s);
        ensureGeneration((await head(s)).value, generation);
        return source;
      });
    },
    /** Traverse a pinned committed catalogue in bounded pages, newest first. */
    sourcePage(pinned:ConversationSnapshot, cursor:{id:string;sequence:number}|null, maxItems:number, signal?:AbortSignal) {
      return run(signal,async s=>{
        if(!snapshotShape(pinned))fail("invalid");limit(maxItems,1,1000);
        const active=(await head(s)).value;ensureGeneration(active,pinned.generation);
        if(pinned.sequence>active.sequence)fail("integrity");
        let next=cursor??(pinned.tail?{id:pinned.tail,sequence:pinned.sequence}:null);
        if(next&&(!recordId(next.id)||!integer(next.sequence)||next.sequence<1||next.sequence>pinned.sequence))fail("invalid");
        await finish(await head(s),s);
        const items:{receipt:Receipt;value:E;memory:M}[]=[];
        for(let count=0;next&&count<maxItems;count++){
          const node=await loadNode(next.id,next.sequence,pinned.generation,s);
          const committed=checked<Receipt>(await store.read(receiptId(node.generation,node.turnId),s),receiptShape);
          if(committed.sequence!==node.sequence||committed.sourceId!==node.sourceId||committed.sourceDigest!==node.sourceDigest)fail("integrity");
          const value=await loadSource(node,s);items.push({receipt:node,value:value[codec.field] as E,memory:extract(node,value)});
          next=node.previous?{id:node.previous,sequence:node.sequence-1}:null;
        }
        ensureGeneration((await head(s)).value,pinned.generation);
        return {items,cursor:next};
      });
    },
    /** Pin a rebuild job in durable storage; retries resume the same snapshot. */
    beginRebuild(buildId: string, signal?: AbortSignal) {
      return run(signal, async (s) => {
        if (!id(buildId)) fail("invalid");
        const old = await store.read(`b-${buildId}`, s);
        if (old) return checked<Build>(old, buildShape);
        const value = snapshot((await head(s)).value);
        return checked<Build>(await store.create(`b-${buildId}`, { identity, snapshot: value, policy, cursor: value.tail, processed: 0 }, s), buildShape);
      });
    },
    /** Bounded background work. Only a complete verified snapshot can publish. */
    rebuildPage(buildId: string, maxItems: number, signal?: AbortSignal) {
      return run(signal, async (s) => {
        if (!id(buildId)) fail("invalid"); limit(maxItems, 1, 1000);
        const record = await store.read(`b-${buildId}`, s);
        const job = checked<Build>(record, buildShape);
        ensureGeneration((await head(s)).value, job.snapshot.generation);
        let cursor = job.cursor; let processed = job.processed;
        for (let count = 0; count < maxItems && cursor; count++) {
          const node = await loadNode(cursor, job.snapshot.sequence - processed, job.snapshot.generation, s);
          const source = await loadSource(node, s);
          await store.create(memoryId(node.generation, node.turnId), extract(node, source), s);
          cursor = node.previous; processed++;
        }
        const updated = { ...job, cursor, processed };
        const saved = await store.compareAndSwap(`b-${buildId}`, record!.etag, updated, s);
        if (!saved) return fail("contention");
        ensureGeneration((await head(s)).value, job.snapshot.generation);
        let published = false;
        if (cursor === null && processed === job.snapshot.sequence) {
          for (let attempt = 0; attempt < 8; attempt++) {
            const previous = await head(s);
            ensureGeneration(previous.value, job.snapshot.generation);
            if (previous.value.projection && previous.value.projection.snapshot.sequence > job.snapshot.sequence) break;
            published = !!await store.compareAndSwap("head", previous.etag, { ...previous.value, projection: { identity, snapshot: job.snapshot, policy } }, s);
            if (published) break;
          }
          ensureGeneration((await head(s)).value, job.snapshot.generation);
        }
        return { processed, published };
      });
    },
    /** Bounded recall; partial=true explicitly reports an unscanned older tail. */
    recall(query: string, limits: { maxScan: number; maxResults: number }, signal?: AbortSignal) {
      return run(signal, async (s) => {
        if (typeof query !== "string" || query.length > 4096) fail("invalid");
        limit(limits.maxScan, 1, 10000); limit(limits.maxResults, 1, 100);
        const active = (await head(s)).value;
        const current = snapshot(active);
        const projection = active.projection;
        const covered = projection?.snapshot.generation === current.generation && samePolicy(projection.policy) ? projection.snapshot.sequence : 0;
        if (covered > current.sequence) fail("integrity");
        const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 64);
        const candidates: { memory: M; score: number }[] = [];
        let cursor = current.tail; let scanned = 0;
        while (cursor && scanned < limits.maxScan) {
          const node = await loadNode(cursor, current.sequence - scanned, current.generation, s);
          let memory: M;
          if (node.sequence <= covered) memory = checked<M>(await store.read(memoryId(node.generation, node.turnId), s), (v) => memoryShape(v, node));
          else memory = extract(node, await loadSource(node, s));
          const words = new Set(memory.fragments.flatMap((f) => f.text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []));
          candidates.push({ memory, score: terms.filter((t) => words.has(t)).length });
          cursor = node.previous; scanned++;
        }
        ensureGeneration((await head(s)).value, current.generation);
        candidates.sort((a, b) => b.score - a.score || b.memory.sequence - a.memory.sequence);
        return { memories: candidates.slice(0, limits.maxResults).map((c) => c.memory), partial: cursor !== null, scanned, projectionSequence: covered };
      });
    },
    /** Immediately fence old recall/rebuild/writes. Host must separately erase old-generation objects, including orphan writes. */
    forget(expectedGeneration: number, signal?: AbortSignal) {
      return run(signal, async (s) => {
        if (!integer(expectedGeneration) || expectedGeneration < 1) fail("invalid");
        const current = await head(s); ensureGeneration(current.value, expectedGeneration);
        const generation = current.value.generation + 1; if (!Number.isSafeInteger(generation)) fail("integrity");
        const result = await store.compareAndSwap("head", current.etag, { identity, generation, sequence: 0, tail: null, pending: null, projection: null }, s);
        if (!result) return fail("contention");
        return { generation, superseded: snapshot(current.value) };
      });
    },
  };
}
