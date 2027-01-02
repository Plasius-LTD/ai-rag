import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("uses the actual packed memory entry in ESM, CJS, strict types and a portable bundle", () => {
  const require = createRequire(import.meta.url);
  const temporary = mkdtempSync(join(tmpdir(), "rag-conversation-consumer-"));
  const run = (cmd: string, args: string[], cwd = process.cwd()) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    run(process.execPath, [require.resolve("tsup/dist/cli-default.js")]);
    const result = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", temporary]));
    const consumer = join(temporary, "consumer"); mkdirSync(consumer);
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
    run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", join(temporary, result[0].filename)], consumer);
    const exercise = `
      const records = new Map(); let serial = 0;
      const wrap = value => ({value:structuredClone(value),digest:JSON.stringify(value),etag:String(++serial)});
      const store = {
        async read(id) { return records.get(id) ?? null; },
        async create(id,value) { if(records.has(id)) return records.get(id); const r=wrap(value);records.set(id,r);return r; },
        async compareAndSwap(id,etag,value) { if((records.get(id)?.etag ?? null)!==etag)return null;const r=wrap(value);records.set(id,r);return r; }
      };
      const identity={worldId:'example-world',actorId:'example-actor',participantId:'example-participant'};
      const memory=module.createConversationMemory({store,identity,policy:{version:'v1',excerptChars:64}});
      await memory.append(1,{turnId:'one',conversationId:'conversation',at:'2026-01-01T00:00:00Z',inputMethod:'text',userText:'Invented source',responseText:'Invented reply',responseState:'generated'});
      await memory.beginRebuild('build'); if(!(await memory.rebuildPage('build',10)).published)throw Error('not published');
      if((await memory.recall('source',{maxScan:10,maxResults:2})).memories.length!==1)throw Error('missing memory');
      await memory.forget(1); if((await memory.recall('source',{maxScan:10,maxResults:2})).memories.length)throw Error('forgotten');
    `;
    run(process.execPath, ["--input-type=module", "-e", `const module=await import('@plasius/ai-rag/conversation-memory');${exercise}`], consumer);
    run(process.execPath, ["-e", `const module=require('@plasius/ai-rag/conversation-memory');(async()=>{${exercise}})().catch(()=>process.exit(1));`], consumer);
    for (const extension of ["mts", "cts"]) writeFileSync(join(consumer, `types.${extension}`), `import {createConversationMemory} from '@plasius/ai-rag/conversation-memory'; const result:ReturnType<typeof createConversationMemory>|undefined=undefined;void result;`);
    run(process.execPath, [require.resolve("typescript/lib/tsc.js"), "--noEmit", "--strict", "--skipLibCheck", "--module", "NodeNext", "--target", "ES2022", "types.mts", "types.cts"], consumer);
    for(const entry of ["source-journal","idle-memory"]){
      run(process.execPath,["--input-type=module","-e",`const m=await import('@plasius/ai-rag/${entry}');if(!Object.values(m).some(v=>typeof v==='function'))throw Error('missing export');`],consumer);
      run(process.execPath,["-e",`if(!Object.values(require('@plasius/ai-rag/${entry}')).some(v=>typeof v==='function'))throw Error('missing export');`],consumer);
    }
    for (const extension of ["mts","cts"]) writeFileSync(join(consumer,`new-types.${extension}`),`import {createSourceJournal} from '@plasius/ai-rag/source-journal';import {createIdleMemoryView} from '@plasius/ai-rag/idle-memory';void createSourceJournal;void createIdleMemoryView;`);
    run(process.execPath,[require.resolve("typescript/lib/tsc.js"),"--noEmit","--strict","--skipLibCheck","--module","NodeNext","--target","ES2022","new-types.mts","new-types.cts"],consumer);
    const { buildSync } = require("esbuild");
    const bundle = buildSync({ stdin: { contents: "export {createConversationMemory} from '@plasius/ai-rag/conversation-memory';export {createSourceJournal} from '@plasius/ai-rag/source-journal';export {createIdleMemoryView} from '@plasius/ai-rag/idle-memory';", resolveDir: consumer }, bundle: true, platform: "browser", write: false, format: "esm" });
    expect(bundle.outputFiles[0].text).not.toMatch(/node:|@azure|OPENAI_API_KEY/);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}, 90_000);
