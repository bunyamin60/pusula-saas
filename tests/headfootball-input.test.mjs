import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
function load(file,deps={}){const{outputText}=ts.transpileModule(fs.readFileSync(new URL('../'+file,import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});const exports={};vm.runInNewContext(outputText,{exports,require(n){return deps[n]}});return exports;}
const physics=load('lib/headFootballPhysics.ts'),{FootballInput}=load('lib/headFootballInput.ts',{'@/lib/headFootballPhysics':physics});
function target(){const ids=new Set();return{setPointerCapture(id){ids.add(id)},hasPointerCapture(id){return ids.has(id)},releasePointerCapture(id){ids.delete(id)},ids}}
test('held direction survives arbitrarily many simulation reads and releases immediately',()=>{
 const c=new FootballInput(),t=target();c.press(1,'right',t);for(let i=0;i<3600;i++)assert.equal(c.snapshot().right,true);c.release(1);assert.equal(c.snapshot().right,false);assert.equal(t.ids.size,0);
});
test('independent contacts allow movement, jump and kick; release/cancel/lost capture clears only that contact',()=>{
 const c=new FootballInput(),t=target();c.press(1,'right',t);c.press(2,'jump',t);c.press(3,'kick',t);assert.equal(Object.values(c.snapshot()).filter(Boolean).length,3);c.release(2);assert.equal(c.snapshot().right,true);assert.equal(c.snapshot().jump,false);assert.equal(c.snapshot().kick,true);c.release(3);c.release(1);assert.equal(Object.values(c.snapshot()).some(Boolean),false);
});
test('two fingers and a keyboard can hold the same action without premature release',()=>{
 const c=new FootballInput(),t=target();c.press(1,'left',t);c.press(2,'left',t);c.key('KeyA',true);c.release(1);c.release(2);assert.equal(c.snapshot().left,true);c.key('KeyA',false);assert.equal(c.snapshot().left,false);
});
test('expired pointer capture fails closed and does not throw or arm an input',()=>{
 const c=new FootballInput(),t=target();t.setPointerCapture=()=>{throw Error('NotFoundError')};assert.equal(c.press(99,'kick',t),false);assert.equal(c.snapshot().kick,false);
});
test('background/disconnect reset releases all captures and keys, late up events remain harmless',()=>{
 const c=new FootballInput(),t=target();c.press(1,'right',t);c.press(2,'kick',t);c.key('KeyW',true);c.clear();assert.equal(t.ids.size,0);assert.equal(Object.values(c.snapshot()).some(Boolean),false);c.release(1);c.key('KeyW',false);assert.equal(Object.values(c.snapshot()).some(Boolean),false);
});
test('release is reentrant and safe if the browser already cancelled capture',()=>{
 const c=new FootballInput(),t=target();t.releasePointerCapture=id=>{t.ids.delete(id);c.release(id)};c.press(1,'right',t);c.release(1);assert.equal(c.snapshot().right,false);c.press(2,'left',t);t.hasPointerCapture=()=>{throw Error('pointer ended')};assert.doesNotThrow(()=>c.clear());assert.equal(c.snapshot().left,false);
});
