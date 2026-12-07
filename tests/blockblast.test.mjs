import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as crypto from "node:crypto";
function load(file,deps={}){
 const {outputText}=ts.transpileModule(fs.readFileSync(new URL("../"+file,import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
 const exports={};vm.runInNewContext(outputText,{exports,Response,Request,URL,TextDecoder,Uint8Array,require(n){assert.ok(n in deps,"Unexpected import "+n);return deps[n];}});return exports;
}
const shapes=load("lib/blockShapes.ts"),rules=load("lib/blockBlastRules.ts",{"@/lib/blockShapes":shapes});
const pieces=Array.from({length:1203},()=>10); // existing 3x3 square
const moves=[{slot:0,row:0,col:0},{slot:1,row:0,col:3},{slot:2,row:3,col:0},{slot:0,row:3,col:3}];
const id="11111111-1111-4111-8111-111111111111";
test("existing catalogue and score: four 3x3 squares, 360 points, terminal",()=>{
 assert.equal(shapes.BLOCK_SHAPES.length,39);assert.equal(shapes.BLOCK_SHAPES[10].id,"sq3");
 assert.equal(crypto.createHash("sha256").update(JSON.stringify(shapes.BLOCK_SHAPES.map(({id,colorId,cells})=>({id,colorId,cells})))).digest("hex"),
  "c6f90e9c6a17ca1b3c16eb8bf9457eb66e0cb653d02838f4413a376b9d6ead91","Rules v1 catalogue changed; version the verifier before changing pieces");
 const r=rules.replayBlast(pieces.slice(0,30),moves);assert.equal(r.score,360);assert.equal(r.over,true);
 assert.equal(r.combo,0);assert.equal(r.needsPieces,false);
});
test("existing line scoring and consecutive combo golden replay",()=>{
 const history=[];for(let row=0;row<6;row++)for(let col=0;col<7;col++)history.push({slot:history.length%3,row,col});
 for(let row=0;row<6;row++)history.push({slot:history.length%3,row,col:7});
 const r=rules.replayBlast(Array(60).fill(0),history);assert.equal(r.score,2160);assert.equal(r.combo,6);
 assert.equal(r.board.flat().filter(Boolean).length,0);
});
test("illegal overlap, bounds, consumed slot, extra moves after game over rejected",()=>{
 for(const invalid of [[...moves,moves[0]],[moves[0],moves[0]],[{slot:0,row:7,col:7}],[{slot:0,row:0,col:0},{slot:1,row:0,col:0}]])assert.throws(()=>rules.replayBlast(pieces.slice(0,30),invalid));
 for(const b of [[{slot:3,row:0,col:0}],[{slot:0.5,row:0,col:0}],[{slot:0,row:-1,col:0}],[{slot:0,row:0,col:NaN}],[{slot:0,row:0,col:0,score:100}],Array(1201).fill(moves[0])])assert.equal(rules.parseBlastMoves(b),null);
});
test("server-issued batch exhaustion is paused, not game over; cannot consume unissued shapes",()=>{
 const seq=Array(30).fill(0),history=[];
 for(let n=0;n<30;n++)history.push({slot:n%3,row:Math.floor(n/8),col:n%8});
 const r=rules.replayBlast(seq,history);assert.equal(r.needsPieces,true);assert.equal(r.over,false);
 assert.throws(()=>rules.replayBlast(seq,[...history,{slot:0,row:7,col:0}]));
});
test("same server sequence/history always reconstructs exactly the same board and score",()=>{
 for(let i=0;i<30;i++)assert.deepEqual(rules.replayBlast(pieces.slice(0,30),moves),rules.replayBlast(pieces.slice(0,30),moves));
});
function fixture(options={}){
 const calls=[];const row={id,rules_version:1,pieces,issued_count:30,moves:[],revision:0,expires_at:"2030-01-01",eligible_at_start:true,status:"active",receipt:null,...options.row};
 const client={async rpc(name,args){calls.push({name,args});if(options.error)return{data:null,error:options.error};
  if(name==="advance_blockblast_attempt")return{data:{...row,status:args.p_complete?"completed":"active",receipt:{accepted:true,rawScore:args.p_verified_score}},error:null};
  return{data:row,error:null};}};
 const server=load("lib/blockBlastServer.ts",{"server-only":{},"node:crypto":crypto,"@/lib/blockShapes":shapes,"@/lib/blockBlastRules":rules,
  "@/lib/guestGameAccessServer":{requireGuestGames:async()=>({sessionId:"server-session"}),throwGameAccrualError:e=>{throw e;}},"@/lib/supabaseAdmin":{getSupabaseAdmin:()=>client},"@/lib/leaderboardServer":{getGameLeaderboard:async()=>[]}});
 const route=load("app/api/blockblast/attempt/route.ts",{"@/lib/blockBlastServer":server,"@/lib/deviceCookie":{resolveDevice:async()=>({id:"cookie-guest",fresh:options.fresh??false})},
  "@/lib/guestSessionServer":{isUuid:s=>s===id},"@/lib/guestGameAccessServer":{gameModuleErrorResponse:()=>null}});
 const request=(body,origin="https://dev.example")=>route.POST(new Request("https://dev.example/api/blockblast/attempt",{method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(body)}));
 return{server,calls,request};
}
test("server creates random hidden sequence; public payload reveals only the first batch",async()=>{
 const f=fixture();const r=await f.request({action:"start",requestKey:id});assert.equal(r.status,200);const data=await r.json();assert.equal(data.pieces.length,30);
 assert.equal(f.calls[0].args.p_pieces.length,1203);assert.equal(f.calls[0].args.p_guest,"cookie-guest");assert.equal(f.calls[0].args.p_session,"server-session");
 assert.equal(data.guest_id,undefined);assert.equal(data.seed,undefined);assert.ok(new Set(f.calls[0].args.p_pieces).size>10);
});
test("server calculates raw score from moves, never trusts a score in the request",async()=>{
 const f=fixture();const r=await f.request({action:"complete",attemptId:id,moves});assert.equal(r.status,200);assert.equal((await r.json()).rawScore,360);
 const write=f.calls.find(c=>c.name==="advance_blockblast_attempt");assert.equal(write.args.p_verified_score,360);assert.equal(write.args.p_revision,0);
});
test("forged score, seed, trust, identity, venue, elapsed and expiry fields rejected before RPC",async()=>{
 for(const field of ["rawScore","raw_score","score","seed","pieces","trusted","reward_eligible","venueId","guestId","playerAccountId","elapsedSeconds","expiresAt"]){
  const f=fixture();assert.equal((await f.request({action:"complete",attemptId:id,moves,[field]:999999})).status,400);assert.equal(f.calls.length,0);
 }
});
test("invalid replay and non-terminal submission cannot reach the commit RPC",async()=>{
 for(const bad of [[moves[0],moves[0]],[moves[0]],[]]){const f=fixture();assert.equal((await f.request({action:"complete",attemptId:id,moves:bad})).status,400);assert.equal(f.calls.filter(c=>c.name==="advance_blockblast_attempt").length,0);}
});
test("checkpoint cannot be branched; exact batch retry returns the same issued sequence",async()=>{
 const checkpoint=Array.from({length:30},(_,n)=>({slot:n%3,row:Math.floor(n/8),col:n%8}));
 const f=fixture({row:{pieces:Array(1203).fill(0),issued_count:60,moves:checkpoint,revision:1}});
 assert.equal((await f.request({action:"batch",attemptId:id,moves:checkpoint})).status,200);assert.equal(f.calls.filter(c=>c.name==="advance_blockblast_attempt").length,0);
 const branch=checkpoint.map(m=>({...m}));branch[0].col=7;assert.equal((await f.request({action:"batch",attemptId:id,moves:branch})).status,409);
});
test("unsigned guest, cross-origin and oversized histories rejected",async()=>{
 assert.equal((await fixture({fresh:true}).request({action:"start",requestKey:id})).status,401);
 assert.equal((await fixture().request({action:"start",requestKey:id},"https://evil.example")).status,403);
 assert.equal((await fixture().request({action:"complete",attemptId:id,moves:[],padding:"x".repeat(70000)})).status,413);
});
test("missing RPC/schema has no client-reported or offline trust fallback",async()=>{
 assert.equal((await fixture({error:{code:"PGRST202"}}).request({action:"start",requestKey:id})).status,503);
 const component=fs.readFileSync(new URL("../components/BlockBlastGame.tsx",import.meta.url),"utf8");
 assert.doesNotMatch(component,/submitQuizScore|confirmStampVisit|dealTray\(/);
});
test.todo("MANUAL DEV: real venue GPS -> verified Block Blast finish -> trusted result/XP/weekly league; no GPS or reward fixture counts");
