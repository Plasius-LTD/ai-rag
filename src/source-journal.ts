import {createSourceCatalog,type CatalogFragment} from "./source-catalog.js";
import {ConversationMemoryError,type ConversationIdentity,type ConversationRecordStore} from "./conversation-memory.js";

/** A typed source with a stable delivery identity, not a display name. */
export interface JournalEvent {readonly eventId:string}
/** Attributed exact extracts; a client report or generated reply is never promoted to a world fact. */
export interface JournalMemory {readonly turnId:string;readonly sequence:number;readonly fragments:readonly CatalogFragment[]}
export type {CatalogFragment} from "./source-catalog.js";

/** Reuses the conversation catalogue/receipt/generation protocol without encoding events as chat. */
export function createSourceJournal<E extends JournalEvent>(options:{
 store:ConversationRecordStore;identity:ConversationIdentity;
 policy:{version:string;excerptChars:number};timeoutMs?:number;
 validate(value:unknown):value is E;
 /** RFC6901 pointers to string fields. Classification is host-owned provenance, not inferred authority. */
 fields(value:E):readonly {field:string;classification:string}[];
}){
 const catalog=createSourceCatalog<E,JournalMemory>(options,{
  field:"event",eventId:v=>v.eventId,
  valid:(v:unknown):v is E=>options.validate(v)&&typeof v.eventId==="string"&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(v.eventId),
  fields:options.fields,
  text(value,field){
   if(!field.startsWith("/")||/~(?:[^01]|$)/.test(field))throw new ConversationMemoryError("invalid");
   let found:unknown=value;
   for(const token of field.slice(1).split("/").map(t=>t.replace(/~1/g,"/").replace(/~0/g,"~"))){
    if(!found||typeof found!=="object"||!Object.hasOwn(found,token))throw new ConversationMemoryError("invalid");
    found=(found as Record<string,unknown>)[token];
   }
   if(typeof found!=="string")throw new ConversationMemoryError("invalid");return found;
  },
 });
 return {
  snapshot:catalog.snapshot,append:catalog.append,sourcePage:catalog.sourcePage,
  beginRebuild:catalog.beginRebuild,rebuildPage:catalog.rebuildPage,recall:catalog.recall,forget:catalog.forget,
  async readEvent(generation:number,eventId:string,signal?:AbortSignal){const source=await catalog.readExchange(generation,eventId,signal);return source?source.event as E:null;},
 };
}
