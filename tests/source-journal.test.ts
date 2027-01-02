import {expect,it} from "vitest";
import {createSourceJournal} from "../src/source-journal.js";
import {createIdleMemoryView} from "../src/idle-memory.js";
import type {ConversationRecordStore} from "../src/conversation-memory.js";

function fixture(){
 const records=new Map<string,{value:unknown;digest:string;etag:string}>();let serial=0;
 const wrap=(value:unknown)=>({value:structuredClone(value),digest:JSON.stringify(value),etag:String(++serial)});
 const store:ConversationRecordStore={
  async read(id){return structuredClone(records.get(id)??null);},
  async create(id,value){const old=records.get(id);if(old){if(old.digest!==JSON.stringify(value))throw Error("collision");return structuredClone(old);}const r=wrap(value);records.set(id,r);return structuredClone(r);},
  async compareAndSwap(id,etag,value){if((records.get(id)?.etag??null)!==etag)return null;const r=wrap(value);records.set(id,r);return structuredClone(r);},
 };
 const identity={worldId:"world-1",actorId:"system-1",participantId:"character-1"};
 const journal=createSourceJournal({store,identity,policy:{version:"event-v1",excerptChars:64},validate:(v:unknown):v is {eventId:string;description:string;authority:false}=>!!v&&typeof v==="object"&&typeof (v as any).eventId==="string"&&typeof (v as any).description==="string"&&(v as any).authority===false,fields:()=>[{field:"/description",classification:"client-report"}]});
 const view=()=>createIdleMemoryView({store,identity,source:journal,policy:{version:"idle-v1",recentLimit:16,summaryLimit:8}});
 const append=(n:number,description=`Invented event ${n}`)=>journal.append(1,{eventId:`event-${n}`,description,authority:false});
 return {records,store,identity,journal,view,append};
}
it("retains exact typed originals and publishes at most16 recent records plus sourced summary",async()=>{
 const f=fixture();for(let i=0;i<150;i++)await f.append(i);
 await f.view().begin("first");let step;do{step=await f.view().advance("first",13);}while(!step.complete);
 const result=await f.view().read();expect(result.recent).toHaveLength(16);expect(result.summary.sourceRecords).toBe(134);expect(result.summary.groups).toHaveLength(8);expect(result.summary.omittedFragments).toBe(126);expect(result.uncompactedRecords).toBe(0);
 expect((await f.journal.readEvent(1,"event-0"))?.description).toBe("Invented event 0");
 for(const g of result.summary.groups){const original=await f.journal.readEvent(1,g.turnId);expect(original!.description.slice(g.start,g.start+g.length)).toBe(g.text);expect(g.sourceDigest).toBeTruthy();}
});
it("resumes after restart, preserves a good view during partial rebuild and reports concurrent tails",async()=>{
 const f=fixture();for(let i=0;i<40;i++)await f.append(i);
 await f.view().begin("good");await f.view().advance("good",100);
 await f.view().begin("partial");await f.view().advance("partial",2);
 await f.append(40);expect((await f.view().read()).uncompactedRecords).toBe(1);
 expect((await f.view().read()).recent[0]!.turnId).toBe("event-40");
 while(!(await f.view().advance("partial",7)).complete){ /* Resume durable pages after restarting the view. */ }
 expect((await f.view().read()).snapshot.sequence).toBe(41);
 expect((await f.view().read()).projectionSequence).toBe(40);
});
it("honours distinct repeated events but makes duplicate delivery idempotent",async()=>{
 const f=fixture();for(let i=0;i<30;i++)await f.append(i,"Repeated invented observation");await f.append(0,"Repeated invented observation");
 expect((await f.journal.snapshot()).sequence).toBe(30);await f.view().begin("repeats");await f.view().advance("repeats",100);
 const r=await f.view().read();expect(r.summary.groups).toHaveLength(1);expect(r.summary.groups[0]!.occurrences).toBe(14);
 await expect(f.journal.append(1,{eventId:"forged",description:"wrong",authority:true} as any)).rejects.toMatchObject({code:"invalid"});
});
it("does not publish corrupt, stale, incomplete or superseded projections",async()=>{
 const f=fixture();for(let i=0;i<20;i++)await f.append(i);
 await f.view().begin("old");await f.view().advance("old",2);await f.append(20);
 await f.view().begin("new");await f.view().advance("new",100);await f.view().advance("old",100);
 expect((await f.view().read()).projectionSequence).toBe(21);
 await f.view().begin("erased");await f.journal.forget(1);
 await expect(f.view().advance("erased",100)).rejects.toMatchObject({code:"stale"});expect((await f.view().read()).recent).toEqual([]);
});
it("rejects invalid bounds, cancelled operations and forged cursors",async()=>{
 const f=fixture();await f.append(0);const snapshot=await f.journal.snapshot();
 await expect(f.journal.sourcePage(snapshot,{id:"../escape",sequence:1},2)).rejects.toMatchObject({code:"invalid"});
 await expect(f.view().advance("none",0)).rejects.toMatchObject({code:"invalid"});
 const c=new AbortController();c.abort();await expect(f.view().begin("aborted",c.signal)).rejects.toMatchObject({code:"aborted"});
});
it("preserves the last complete summary when an original fails integrity verification",async()=>{
 const f=fixture();for(let i=0;i<20;i++)await f.append(i);
 await f.view().begin("good");await f.view().advance("good",100);
 await f.append(20);await f.view().begin("corrupt");await f.view().advance("corrupt",1);
 const source=f.records.get("s-1-event-0")!;source.digest="corrupt";
 await expect(f.view().advance("corrupt",100)).rejects.toMatchObject({code:"integrity"});
 expect((await f.view().read()).projectionSequence).toBe(20);
});
it("keeps corrections as separate exact sources and exposes long-excerpt truncation",async()=>{
 const f=fixture();await f.append(0,"I prefer invented red cloth");await f.append(1,"Correction: I prefer invented blue cloth "+"x".repeat(100));
 for(let i=2;i<18;i++)await f.append(i);
 await f.view().begin("corrections");await f.view().advance("corrections",100);
 const result=await f.view().read();expect(result.summary.groups.map(g=>g.turnId)).toEqual(["event-1","event-0"]);
 expect(result.summary.groups[0]!.truncated).toBe(true);expect(result.summary.groups[0]!.classification).toBe("client-report");
 expect((await f.journal.readEvent(1,"event-0"))!.description).toBe("I prefer invented red cloth");
});

it.each([
 {version:"idle-v2",recentLimit:16,summaryLimit:8},
 {version:"idle-v1",recentLimit:8,summaryLimit:8},
 {version:"idle-v1",recentLimit:16,summaryLimit:4},
])("treats an outdated idle policy as a cache miss until a complete replacement",async policy=>{
 const f=fixture();
 for(let i=0;i<20;i++)await f.append(i);
 const old=f.view();await old.begin("old-policy");await old.advance("old-policy",100);
 const oldHead=structuredClone(f.records.get("idle-head"));
 const current=createIdleMemoryView({store:f.store,identity:f.identity,source:f.journal,policy});
 const missing=await current.read();
 expect(missing.projectionSequence).toBe(0);
 expect(missing.recent.map(m=>m.sequence)).toEqual(Array.from({length:policy.recentLimit},(_,i)=>20-i));
 expect(missing.summary).toEqual({sourceRecords:0,omittedFragments:0,groups:[]});
 expect(missing.uncompactedRecords).toBe(20-policy.recentLimit);
 expect(f.records.get("idle-head")).toEqual(oldHead);
 expect((await f.journal.readEvent(1,"event-0"))?.description).toBe("Invented event 0");
 await current.begin("new-policy");expect((await current.advance("new-policy",1)).published).toBe(false);
 expect((await current.read()).projectionSequence).toBe(0);
 expect((await current.advance("new-policy",100)).published).toBe(true);
 const replaced=await current.read();
 expect(replaced.projectionSequence).toBe(20);
 expect(replaced.summary.sourceRecords).toBe(20-policy.recentLimit);
 expect(replaced.uncompactedRecords).toBe(0);
});
it("does not interpret an invalid or foreign idle projection as a policy cache miss",async()=>{
 const f=fixture();await f.append(0);
 await f.view().begin("valid");await f.view().advance("valid",5);
 const stored=f.records.get("idle-head")!;
 const valid=stored.value;
 stored.value={identity:f.identity,snapshot:{generation:1,sequence:1,tail:"n-1-1-event-0"},policy:{version:"idle-v2",recentLimit:17,summaryLimit:8},recent:[],summary:{sourceRecords:0,omittedFragments:0,groups:[]}};
 await expect(f.view().read()).rejects.toMatchObject({code:"integrity"});
 stored.value=valid;
 const foreign=createIdleMemoryView({store:f.store,identity:{...f.identity,participantId:"foreign-character"},source:f.journal,policy:{version:"idle-v2",recentLimit:16,summaryLimit:8}});
 await expect(foreign.read()).rejects.toMatchObject({code:"integrity"});
 expect((await f.view().read()).projectionSequence).toBe(1);
});
it("rejects non-cloneable journal inputs through the controlled promise and captures valid payloads immediately",async()=>{
 const f=fixture();
 const malformed={eventId:"bad-clone",description:"Invented report",authority:false as const,callback:()=>0};
 const result=f.journal.append(1,malformed);
 await expect(result).rejects.toMatchObject({code:"invalid",message:"Conversation memory operation failed."});
 expect(f.records.size).toBe(0);
 const event={eventId:"capture",description:"Original report",authority:false as const};
 const pending=f.journal.append(1,event);
 event.description="Mutated after submission";
 await expect(pending).resolves.toMatchObject({sequence:1});
 expect((await f.journal.readEvent(1,event.eventId))?.description).toBe("Original report");
});
