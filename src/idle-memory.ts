import {ConversationMemoryError,type ConversationIdentity,type ConversationRecordStore,type ConversationSnapshot} from "./conversation-memory.js";
import type {CatalogFragment} from "./source-catalog.js";
import type {JournalMemory} from "./source-journal.js";

interface Cursor {id:string;sequence:number}
/** Host supplies a private, already authorised catalogue, not caller-selected owner IDs. */
export interface IdleSourcePort {
 snapshot(signal?:AbortSignal):Promise<ConversationSnapshot>;
 sourcePage(snapshot:ConversationSnapshot,cursor:Cursor|null,maxItems:number,signal?:AbortSignal):Promise<{items:readonly {memory:JournalMemory}[];cursor:Cursor|null}>;
}
export interface IdleSummaryGroup extends CatalogFragment {readonly turnId:string;readonly sequence:number;readonly occurrences:number}
export interface IdleSummary {sourceRecords:number;omittedFragments:number;groups:IdleSummaryGroup[]}
interface Policy {version:string;recentLimit:number;summaryLimit:number}
interface View {identity:ConversationIdentity;snapshot:ConversationSnapshot;policy:Policy;recent:JournalMemory[];summary:IdleSummary}
interface Job extends View {processed:number;cursor:Cursor|null}
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const integer=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>=0;
const id=(v:unknown):v is string=>typeof v==="string"&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(v);
const fail=(code:ConstructorParameters<typeof ConversationMemoryError>[0]):never=>{throw new ConversationMemoryError(code);};
const bounded=(v:number,min:number,max:number)=>{if(!integer(v)||v<min||v>max)fail("invalid");return v;};

/**
 * Resumable deterministic idle compaction. Originals are never changed or removed.
 * Summaries are bounded attributed extracts, with explicit omissions and uncovered tails.
 * Schedule this outside the decision deadline; use a disposable local view cache for decisions.
 */
export function createIdleMemoryView(options:{store:ConversationRecordStore;identity:ConversationIdentity;source:IdleSourcePort;policy:Policy;timeoutMs?:number}){
 const identity={...options.identity},policy={...options.policy};
 if(!Object.values(identity).every(id)||!id(policy.version)||policy.version.length>16)fail("invalid");
 bounded(policy.recentLimit,1,16);bounded(policy.summaryLimit,1,128);
 const timeout=bounded(options.timeoutMs??10000,1,300000);
 const same=(v:unknown)=>object(v)&&Object.keys(identity).every(k=>v[k]===identity[k as keyof ConversationIdentity]);
 const snap=(v:unknown):v is ConversationSnapshot=>object(v)&&integer(v.generation)&&v.generation>0&&integer(v.sequence)&&(v.sequence===0?v.tail===null:typeof v.tail==="string"&&/^[a-z0-9-]{1,128}$/.test(v.tail));
 const fragment=(v:unknown)=>object(v)&&typeof v.sourceId==="string"&&typeof v.sourceDigest==="string"&&typeof v.field==="string"&&typeof v.classification==="string"&&v.start===0&&integer(v.length)&&v.length<=8192&&typeof v.text==="string"&&v.text.length===v.length&&typeof v.truncated==="boolean";
 const memory=(v:unknown)=>object(v)&&id(v.turnId)&&integer(v.sequence)&&Array.isArray(v.fragments)&&v.fragments.length<=32&&v.fragments.every(fragment);
 const policyShape=(v:unknown):v is Policy=>object(v)&&id(v.version)&&v.version.length<=16&&integer(v.recentLimit)&&v.recentLimit>=1&&v.recentLimit<=16&&integer(v.summaryLimit)&&v.summaryLimit>=1&&v.summaryLimit<=128;
 const samePolicy=(v:Policy)=>v.version===policy.version&&v.recentLimit===policy.recentLimit&&v.summaryLimit===policy.summaryLimit;
 const viewShape=(v:unknown):v is View=>object(v)&&same(v.identity)&&snap(v.snapshot)&&policyShape(v.policy)&&
  Array.isArray(v.recent)&&v.recent.length<=v.policy.recentLimit&&v.recent.every(memory)&&object(v.summary)&&integer(v.summary.sourceRecords)&&integer(v.summary.omittedFragments)&&Array.isArray(v.summary.groups)&&v.summary.groups.length<=v.policy.summaryLimit&&v.summary.groups.every(g=>fragment(g)&&object(g)&&id(g.turnId)&&integer(g.sequence)&&integer(g.occurrences)&&g.occurrences>0);
 const currentViewShape=(v:unknown):v is View=>viewShape(v)&&samePolicy(v.policy);
 const checked=<T>(v:unknown,valid:(v:unknown)=>boolean):T=>{if(!valid(v))fail("integrity");return v as T;};
 async function run<T>(signal:AbortSignal|undefined,work:(s:AbortSignal)=>Promise<T>){
  if(signal?.aborted)fail("aborted");const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
  let abort:(()=>void)|undefined;
  const stop=new Promise<never>((_,reject)=>{
   abort=()=>{controller.abort();reject(new ConversationMemoryError("aborted"));};signal?.addEventListener("abort",abort,{once:true});
   timer=setTimeout(()=>{controller.abort();reject(new ConversationMemoryError("timeout"));},timeout);
  });
  try{return await Promise.race([work(controller.signal),stop]);}catch(e){if(e instanceof ConversationMemoryError)throw e;return fail("unavailable");}
  finally{clearTimeout(timer);if(abort)signal?.removeEventListener("abort",abort);}
 }
 const read=async(key:string,s:AbortSignal)=>{if(s.aborted)fail("aborted");const r=await options.store.read(key,s);if(s.aborted)fail("aborted");return r;};
 const cas=async(key:string,etag:string|null,value:unknown,s:AbortSignal)=>{if(s.aborted)fail("aborted");const r=await options.store.compareAndSwap(key,etag,value,s);if(s.aborted)fail("aborted");return r;};
 const fresh=async(generation:number,s:AbortSignal)=>{if((await options.source.snapshot(s)).generation!==generation)fail("stale");};
 const key=(buildId:string)=>{if(!id(buildId))fail("invalid");return `idle-job-${buildId}`;};
 return {
  /** Persist a pinned source-only rebuild. Reusing an ID resumes its original snapshot. */
  begin(buildId:string,signal?:AbortSignal){return run(signal,async s=>{
   const name=key(buildId),old=await read(name,s);if(old){const job=checked<Job>(old.value,currentViewShape);await fresh(job.snapshot.generation,s);return job.snapshot;}
   const snapshot=await options.source.snapshot(s);
   const job:Job={identity,snapshot,policy,processed:0,cursor:snapshot.tail?{id:snapshot.tail,sequence:snapshot.sequence}:null,recent:[],summary:{sourceRecords:0,omittedFragments:0,groups:[]}};
   const saved=await cas(name,null,job,s);if(!saved)fail("contention");await fresh(snapshot.generation,s);return snapshot;
  });},
  /** One bounded durable page; a complete build is the only publication unit. */
  advance(buildId:string,maxItems:number,signal?:AbortSignal){return run(signal,async s=>{
   bounded(maxItems,1,1000);const name=key(buildId),record=await read(name,s);
   const job=structuredClone(checked<Job>(record?.value,v=>currentViewShape(v)&&object(v)&&integer(v.processed)&&v.processed<=v.snapshot.sequence&&(v.processed===v.snapshot.sequence?v.cursor===null:object(v.cursor)&&v.cursor.sequence===v.snapshot.sequence-v.processed&&typeof v.cursor.id==="string")));
   await fresh(job.snapshot.generation,s);
   if(job.processed<job.snapshot.sequence){
    const page=await options.source.sourcePage(job.snapshot,job.cursor,maxItems,s);
    if(!page.items.length||page.items.length>maxItems)fail("integrity");
    for(const {memory:m} of page.items){
     if(!memory(m)||m.sequence!==job.snapshot.sequence-job.processed)fail("integrity");
     if(job.recent.length<policy.recentLimit)job.recent.push(m);
     else {job.summary.sourceRecords++;for(const f of m.fragments){
      const existing=job.summary.groups.find(g=>g.field===f.field&&g.classification===f.classification&&g.text===f.text&&g.truncated===f.truncated);
      if(existing)job.summary.groups[job.summary.groups.indexOf(existing)]={...existing,occurrences:existing.occurrences+1};else if(job.summary.groups.length<policy.summaryLimit)job.summary.groups.push({...f,turnId:m.turnId,sequence:m.sequence,occurrences:1});else job.summary.omittedFragments++;
     }}job.processed++;
    }
    job.cursor=page.cursor;if((job.cursor===null)!==(job.processed===job.snapshot.sequence))fail("integrity");
    if(!await cas(name,record!.etag,job,s))fail("contention");
   }
   let published=false;const complete=job.processed===job.snapshot.sequence;
   if(complete){
    const view:View={identity,snapshot:job.snapshot,policy,recent:job.recent,summary:job.summary};
    for(let attempt=0;attempt<8;attempt++){
     await fresh(job.snapshot.generation,s);const old=await read("idle-head",s);
     // Previous policy versions can be replaced, but a newer same-generation view cannot regress.
     if(old){const v=checked<{identity:ConversationIdentity;snapshot:ConversationSnapshot}>(old.value,v=>object(v)&&same(v.identity)&&snap(v.snapshot));if(v.snapshot.generation>job.snapshot.generation)fail("stale");if(v.snapshot.generation===job.snapshot.generation&&v.snapshot.sequence>job.snapshot.sequence)break;}
     if(await cas("idle-head",old?.etag??null,view,s)){published=true;break;}
    }
    await fresh(job.snapshot.generation,s);
   }
   return {complete,published,processed:job.processed};
  });},
  /** Bounded16+summary read with explicit coverage gaps; it never scans an entire archive. */
  read(signal?:AbortSignal){return run(signal,async s=>{
   const snapshot=await options.source.snapshot(s),record=await read("idle-head",s);
   const old=record?.value;
   let view:View|undefined;
   if(old){
    const header=checked<{snapshot:ConversationSnapshot}>(old,v=>object(v)&&same(v.identity)&&snap(v.snapshot));
    if(header.snapshot.generation===snapshot.generation){
     const candidate=checked<View>(old,viewShape);
     if(candidate.snapshot.sequence>snapshot.sequence)fail("integrity");
     // Validate the stored view using its original policy. A valid older policy
     // is a cache miss, not corrupt data, and is left intact until publication.
     if(samePolicy(candidate.policy))view=candidate;
    }
   }
   const current=await options.source.sourcePage(snapshot,null,policy.recentLimit,s);
   await fresh(snapshot.generation,s);
   const covered=Math.max(0,(view?.snapshot.sequence??0)-policy.recentLimit),older=Math.max(0,snapshot.sequence-policy.recentLimit);
   return {snapshot,projectionSequence:view?.snapshot.sequence??0,recent:current.items.map(i=>i.memory),summary:view?.summary??{sourceRecords:0,omittedFragments:0,groups:[]},uncompactedRecords:Math.max(0,older-covered)};
  });},
 };
}
