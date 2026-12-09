import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
function load(file,deps={}){
 const {outputText}=ts.transpileModule(fs.readFileSync(new URL('../'+file,import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
 const exports={};vm.runInNewContext(outputText,{exports,require(n){assert.ok(n in deps,n);return deps[n]}});return exports;
}
const p=load('lib/headFootballPhysics.ts'),bot=load('lib/headFootballBot.ts',{'@/lib/headFootballPhysics':p});
const playing=()=>({...p.startFootballMatch(),phase:'playing'});
function rng(seed){return()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2**32}}
test('prediction uses live physics including rebounds without mutating live match',()=>{
 const s=playing();s.ball={x:700,y:365,vx:200,vy:200};const original=JSON.stringify(s),copy=JSON.parse(original);
 for(let i=0;i<48;i++)p.stepFootball(copy,p.idleInput());
 const predicted=bot.predictFootballBall(s,.4);assert.equal(JSON.stringify(s),original);assert.equal(predicted.x,copy.ball.x);assert.equal(predicted.y,copy.ball.y);
});
test('levels have strictly faster reactions, better prediction and fewer errors',()=>{
 const {easy:e,medium:m,hard:h}=bot.BOT_LEVELS;assert.ok(e.reactionMs>m.reactionMs&&m.reactionMs>h.reactionMs);assert.ok(e.mistakeRate>m.mistakeRate&&m.mistakeRate>h.mistakeRate);assert.ok(e.aimError>m.aimError&&m.aimError>h.aimError);assert.ok(e.horizon<m.horizon&&m.horizon<h.horizon);
});
test('attack, retreat, high-ball jump and goal-facing shot use only legal controls',()=>{
 const run=s=>bot.footballBotControls(s,bot.createBotBrain(),'hard',()=>.5);
 const attack=playing();assert.equal(run(attack).left,true);
 const defend=playing();defend.ball={x:860,y:330,vx:200,vy:30};assert.equal(run(defend).right,true);
 const high=playing();high.ball={x:700,y:260,vx:-20,vy:30};assert.equal(run(high).jump,true);
 const shot=playing();shot.ball={x:680,y:350,vx:0,vy:0};assert.equal(run(shot).kick,true);
 const behind=playing();behind.ball={x:780,y:350,vx:0,vy:0};assert.equal(run(behind).kick,false);
});
test('reaction delay, mistake and jump release do not mutate match or returned controls',()=>{
 const s=playing(),brain=bot.createBotBrain(),before=JSON.stringify(s);const a=bot.footballBotControls(s,brain,'easy',()=>.5);assert.equal(JSON.stringify(s),before);
 a.left=false;assert.equal(brain.controls.left,true);s.ball.x=900;s.ticks=1;assert.equal(bot.footballBotControls(s,brain,'easy',()=>.5).left,true);
 s.ticks=brain.nextTick;assert.equal(bot.footballBotControls(s,brain,'easy',()=>.5).right,true);
 assert.deepEqual(Object.values(bot.footballBotControls(playing(),bot.createBotBrain(),'easy',()=>0)),[false,false,false,false]);
 const h=playing();h.ball={x:700,y:260,vx:0,vy:0};const b=bot.createBotBrain();assert.equal(bot.footballBotControls(h,b,'easy',()=>.5).jump,true);h.ticks=11;assert.equal(bot.footballBotControls(h,b,'easy',()=>.5).jump,false);
});
for(const level of Object.keys(bot.BOT_LEVELS))test(level+' full simulated match stays within the original physics and produces a fresh rematch',()=>{
 const s=p.startFootballMatch(),brain=bot.createBotBrain(),random=rng(31);let moves=0,jumps=0,kicks=0;
 for(let i=0;i<15000&&s.phase!=='finished';i++){
  const c=bot.footballBotControls(s,brain,level,random);moves+=Number(c.left||c.right);jumps+=Number(c.jump);kicks+=Number(c.kick);
  assert.ok(!c.left||!c.right);p.stepFootball(s,[p.idleControls(),c]);
  assert.ok(s.players[1].x>=78&&s.players[1].x<=922);assert.ok(Math.abs(s.players[1].vx)<=260.00001);assert.ok(s.players[1].y<=358);
 }
 assert.equal(s.phase,'finished');assert.equal(s.remaining,0);assert.ok(moves>0&&jumps>0&&kicks>0);assert.ok(s.scores[1]>0,'bot should score against an idle opponent');
 const fresh=p.startFootballMatch();assert.equal(fresh.remaining,60);assert.equal(fresh.scores.join(), '0,0');
});
