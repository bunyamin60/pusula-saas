import assert from 'node:assert/strict';

// Only in the browser test process: observes original canvas transforms and
// physical pointer IDs. No fixture or diagnostic branch ships with the app.
export async function controlProbe(page,side=0){
 await page.evaluate(side=>{
  window.controlProbe={ids:{},events:[],x:null,min:1000,max:0,index:0};
  for(const name of ['gotpointercapture','lostpointercapture','pointerdown','pointerup','pointercancel'])addEventListener(name,e=>{const d=window.controlProbe;d.events.push({type:e.type,id:e.pointerId});if(d.events.length>25)d.events.shift()},true);
  addEventListener('pointerdown',e=>{const b=e.target.closest?.('button');if(b)window.controlProbe.ids[b.getAttribute('aria-label')]=e.pointerId},true);
  const p=CanvasRenderingContext2D.prototype,fill=p.fillRect,translate=p.translate;
  p.fillRect=function(x,y,w,h){if(x===0&&y===0&&w===1000&&h===500)window.controlProbe.index=0;return fill.call(this,x,y,w,h)};
  p.translate=function(x,y){const d=window.controlProbe;if(y>0&&d.index++===side){d.x=x;d.min=Math.min(d.min,x);d.max=Math.max(d.max,x)}return translate.call(this,x,y)};
 },side);
}

export async function controlsRegression(page,context,{webkit=false,side=0,lifecycle=true}={}){
 const checks=[],cdp=webkit?null:await context.newCDPSession(page),heldKeys=[];let touching=false;
 await controlProbe(page,side);
 const button=label=>page.getByRole('button',{name:label,exact:true});
 await page.waitForFunction(()=>document.querySelector('[data-football-control=right]')?.disabled===false);
 async function end(){if(cdp){if(touching)await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});touching=false}else await page.mouse.up();for(const key of heldKeys.splice(0))await page.keyboard.up(key);}
 async function hold(labels){
  const points=[];for(let i=0;i<labels.length;i++){const b=await button(labels[i]).boundingBox();points.push({x:b.x+b.width/2,y:b.y+b.height/2,id:i+1,radiusX:5,radiusY:5})}
  if(cdp){await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:points});touching=true}
  else{await page.mouse.move(points[0].x,points[0].y);await page.mouse.down();for(const label of labels.slice(1)){const key={'Zıpla':'KeyW','Şut':'KeyF','Sağa':'KeyD','Sola':'KeyA'}[label];heldKeys.push(key);await page.keyboard.down(key)}}
  return points;
 }
 const viewport=page.viewportSize(),boxes=await Promise.all(['Sola','Sağa','Zıpla','Şut'].map(x=>button(x).boundingBox()));
 assert.ok(boxes[1].x+boxes[1].width<viewport.width*.4);assert.ok(boxes[2].x>viewport.width*.6);
 for(const b of boxes){assert.ok(b.width>=58&&b.height>=58);assert.ok(b.y>viewport.height*.6);assert.ok(b.x>=0&&b.x+b.width<=viewport.width)}checks.push('split_thumb_zones_large_buttons');
 await page.waitForFunction(()=>window.controlProbe.x!==null);
 const direction=await page.evaluate(()=>window.controlProbe.x>600?'Sola':'Sağa');
 const points=await hold([direction]);await page.waitForTimeout(350);
 assert.equal(await button(direction).getAttribute('aria-pressed'),'true');
 await page.setViewportSize({width:viewport.width,height:viewport.height-10});await page.waitForTimeout(2800);
 assert.equal(await button(direction).getAttribute('aria-pressed'),'true');
 const drawing=await page.evaluate(()=>window.controlProbe);assert.ok(drawing.max-drawing.min>20);checks.push('long_hold_continuous_movement_survives_same_orientation_resize');
 if(cdp)await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...points[0],x:viewport.width/2,y:110}]});else await page.mouse.move(viewport.width/2,110);
 assert.equal(await button(direction).getAttribute('aria-pressed'),'true');await end();assert.equal(await button(direction).getAttribute('aria-pressed'),'false');checks.push('captured_drag_outside_and_release');
 await page.setViewportSize(viewport);
 const triple=await hold(['Sağa','Zıpla','Şut']);await page.waitForTimeout(400);assert.equal(await page.locator('[data-football-control][aria-pressed=true]').count(),3);
 if(cdp){await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[triple[0]]});await page.waitForTimeout(100);assert.equal(await button('Sağa').getAttribute('aria-pressed'),'false',JSON.stringify(await page.evaluate(()=>window.controlProbe.events)));assert.equal(await button('Zıpla').getAttribute('aria-pressed'),'true');assert.equal(await button('Şut').getAttribute('aria-pressed'),'true')}
 await end();assert.equal(await page.locator('[data-football-control][aria-pressed=true]').count(),0);checks.push(webkit?'mouse_plus_keyboard_three_commands':'real_three_finger_touch_independent_release');
 await hold(['Sağa']);await page.keyboard.down('KeyD');await end();assert.equal(await button('Sağa').getAttribute('aria-pressed'),'true');await page.keyboard.up('KeyD');assert.equal(await button('Sağa').getAttribute('aria-pressed'),'false');checks.push('keyboard_and_touch_ownership');
 await hold(['Sağa']);
 if(cdp){await cdp.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});touching=false}else await button('Sağa').evaluate(b=>b.dispatchEvent(new PointerEvent('pointercancel',{pointerId:window.controlProbe.ids['Sağa'],bubbles:true})));
 await page.waitForTimeout(100);assert.equal(await button('Sağa').getAttribute('aria-pressed'),'false');await end();checks.push('pointercancel_clears_contact');
 const captured=await hold(['Sağa']);
 // Capture becomes active on the next pointer event. Releasing WebKit's
 // pending capture before gotpointercapture legitimately emits no lost event.
 if(cdp)await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:captured.map(p=>({...p,x:p.x+1}))});else await page.mouse.move(captured[0].x+1,captured[0].y);
 await button('Sağa').evaluate(b=>b.releasePointerCapture(window.controlProbe.ids['Sağa']));
 if(cdp)await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:captured.map(p=>({...p,x:p.x+3}))});else await page.mouse.move(captured[0].x+3,captured[0].y);
 await page.waitForTimeout(150);assert.equal(await button('Sağa').getAttribute('aria-pressed'),'false',JSON.stringify(await page.evaluate(()=>window.controlProbe.events)));await end();checks.push('lostpointercapture_clears_contact');
 await button('Sağa').dispatchEvent('pointerdown',{pointerId:9999,pointerType:'touch',buttons:1});assert.equal(await button('Sağa').getAttribute('aria-pressed'),'false');checks.push('expired_capture_fails_closed_without_throw');
 if(lifecycle){
  for(const name of ['blur','pagehide','offline']){await hold(['Sağa']);await page.evaluate(name=>dispatchEvent(new Event(name)),name);await page.locator('[data-football-control=right][aria-pressed=false]').waitFor({timeout:2000});await end()}checks.push('blur_pagehide_offline_handlers_clear_held_inputs');
  await hold(['Sağa']);await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));delete document.hidden});await page.locator('[data-football-control=right][aria-pressed=false]').waitFor({timeout:2000});await end();checks.push('visibilitychange_handler_clears_held_inputs');
 }
 await hold(['Sağa']);await page.setViewportSize({width:390,height:844});await page.waitForTimeout(150);assert.equal(await button('Sağa').getAttribute('aria-pressed'),'false');await end();await page.setViewportSize(viewport);checks.push('orientation_change_releases_all');
 await page.waitForFunction(()=>document.querySelector('[data-football-control=right]')?.disabled===false);
 const gestures=await page.locator('main[aria-label]').evaluate(el=>({
  contextMenuBlocked:!el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true})),
  selectionBlocked:!el.dispatchEvent(new Event('selectstart',{bubbles:true,cancelable:true})),
  gestureBlocked:!el.dispatchEvent(new Event('gesturestart',{bubbles:true,cancelable:true})),
  touchAction:getComputedStyle(el).touchAction,
  callout:getComputedStyle(el).getPropertyValue('-webkit-touch-callout'),
  calloutSupported:CSS.supports('-webkit-touch-callout','none'),
  scrollLocked:document.body.style.overflow==='hidden',scale:visualViewport?.scale??1
 }));
 assert.equal(gestures.contextMenuBlocked,true);assert.equal(gestures.selectionBlocked,true);assert.equal(gestures.gestureBlocked,true);assert.equal(gestures.touchAction,'none');assert.equal(gestures.scrollLocked,true);assert.equal(gestures.scale,1);if(gestures.calloutSupported)assert.equal(gestures.callout,'none');checks.push('context_selection_gesture_scroll_guards');
 return{checks,inputMethod:webkit?'real WebKit mouse + keyboard; cancellation/lifecycle events injected':'Chrome CDP real multi-touch; lifecycle events injected',iosTouchCallout:gestures.calloutSupported?'CSS verified':'iOS-only; physical Safari TODO'};
}
