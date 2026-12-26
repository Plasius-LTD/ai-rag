import { createSourceCatalog } from "./source-catalog.js";

/** Inject a private, scoped, integrity-verifying conditional record store. */
export interface ConversationRecordStore {
  read(id: string, signal?: AbortSignal): Promise<StoredConversationRecord | null>;
  create(id: string, value: unknown, signal?: AbortSignal): Promise<StoredConversationRecord>;
  compareAndSwap(id: string, etag: string | null, value: unknown, signal?: AbortSignal): Promise<StoredConversationRecord | null>;
}
/** Digests and ETags come from the verified storage adapter, never from the player. */
export interface StoredConversationRecord { readonly value: unknown; readonly digest: string; readonly etag: string }
/** Host-authorized owner and participant identities; display names do not grant access. */
export interface ConversationIdentity { readonly worldId: string; readonly actorId: string; readonly participantId: string }
/** Exact received input and generated response, excluding privileged reasoning/planner data. */
export interface ConversationExchange {
  readonly turnId: string;
  /** Correlate separately archived input and generated-response events. */
  readonly requestId?: string;
  readonly conversationId: string;
  readonly at: string;
  readonly inputMethod: "text" | "voice" | "event";
  readonly userText: string;
  readonly responseText: string;
  readonly responseState: "generated" | "not-generated";
}
/** A pinned immutable catalog root; newer commits do not change its ancestry. */
export interface ConversationSnapshot { readonly generation: number; readonly sequence: number; readonly tail: string | null }
/** A reference into exact UTF-16 code-unit ranges of an original source field. */
export interface ConversationMemoryFragment {
  readonly sourceId: string; readonly sourceDigest: string;
  readonly field: "userText" | "responseText";
  readonly classification: "participant-statement" | "generated-response";
  readonly start: number; readonly length: number; readonly text: string; readonly truncated: boolean;
}
/** Deterministic extractive memory; neither participant claims nor generated replies are facts. */
export interface SourcedConversationMemory {
  readonly turnId: string; readonly sequence: number;
  readonly fragments: readonly ConversationMemoryFragment[];
}
/** Safe errors contain no conversation, owner identifiers or adapter diagnostics. */
export class ConversationMemoryError extends Error {
  constructor(readonly code: "invalid" | "integrity" | "stale" | "contention" | "unavailable" | "aborted" | "timeout") {
    super("Conversation memory operation failed."); this.name = "ConversationMemoryError";
  }
}

/** Backward-compatible conversation archive with exact original source formats. */
export function createConversationMemory(options: {
  store: ConversationRecordStore; identity: ConversationIdentity;
  policy: { version: string; excerptChars: number }; timeoutMs?: number; maxTextChars?: number;
}) {
 const maxText = options.maxTextChars ?? 64 * 1024;
 const own = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
 const id = (v: unknown) => typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v);
 const catalog = createSourceCatalog<ConversationExchange, SourcedConversationMemory>(options, {
  field: "exchange", eventId: v => v.turnId,
  valid: (v: unknown): v is ConversationExchange => own(v) && id(v.turnId) && id(v.conversationId) && typeof v.at === "string" && v.at.length <= 64 && Number.isFinite(Date.parse(v.at)) &&
   ["text", "voice", "event"].includes(String(v.inputMethod)) && (v.responseState === "generated" || v.responseState === "not-generated" && v.responseText === "") && (v.requestId === undefined || id(v.requestId)) &&
   typeof v.userText === "string" && v.userText.length <= maxText && typeof v.responseText === "string" && v.responseText.length <= maxText && v.userText.length + v.responseText.length > 0 &&
   Object.keys(v).filter(k => k !== "requestId").sort().join() === "at,conversationId,inputMethod,responseState,responseText,turnId,userText",
  fields: () => [{field:"userText",classification:"participant-statement"},{field:"responseText",classification:"generated-response"}],
  text: (value,field) => value[field as "userText" | "responseText"],
 });
 return {...catalog,async readExchange(generation:number,turnId:string,signal?:AbortSignal){
  const source=await catalog.readExchange(generation,turnId,signal);
  return source?{identity:source.identity,generation:source.generation,exchange:source.exchange as ConversationExchange}:null;
 }};
}
