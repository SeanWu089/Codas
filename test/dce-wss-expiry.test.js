import assert from 'node:assert/strict';
import test from 'node:test';
import {retireIdlePredecessor} from '../deploy/cloudflare-dce/socket-expiry.js';

function fixture(){
  let now=125000,core='other',attachment={nodeId:'target',verifier:'verifier',lastFrameAt:70000};
  const retired=[];
  const old={readyState:1,deserializeAttachment:()=>attachment,serializeAttachment:a=>{attachment=a},
    close(code){assert.equal(code,1001);this.readyState=2;}};
  const ctx={getWebSockets:id=>{assert.equal(id,'target');return [old];},
    getWebSocketAutoResponseTimestamp:ws=>{assert.equal(ws,old);return new Date(79999);}};
  const enter=()=>retireIdlePredecessor(ctx,'target','verifier',core,ws=>retired.push(ws),now);
  return {ctx,old,retired,enter,advance:ms=>{now+=ms;},active:()=>{core='target';}};
}

test('rejoin fences a silent predecessor exactly once after the heartbeat deadline',()=>{
  const x=fixture();
  x.advance(-1);
  assert.equal(x.enter(),false);
  assert.equal(x.old.readyState,1);
  x.advance(1);
  assert(x.enter());
  assert.equal(x.old.readyState,2);
  assert(x.enter());
  assert.deepEqual(x.retired,[x.old]);
});

test('recent inbound traffic or an active Core prevents displacement',()=>{
  for(const configure of [x=>x.active(),
      x=>x.old.serializeAttachment({...x.old.deserializeAttachment(),lastFrameAt:124997}),
      x=>x.ctx.getWebSocketAutoResponseTimestamp=()=>new Date(120000)]){
    const x=fixture();configure(x);
    assert.equal(x.enter(),false);
    assert.equal(x.old.readyState,1);
    assert.deepEqual(x.retired,[]);
  }
});

test('first ping missing and legacy sockets must have a full silent interval',()=>{
  const x=fixture();
  delete x.old.deserializeAttachment().lastFrameAt;
  x.ctx.getWebSocketAutoResponseTimestamp=()=>null;
  assert.equal(x.enter(),false);
  x.advance(45000);assert.equal(x.enter(),false);
  x.advance(1);assert(x.enter());
  const y=fixture();
  y.ctx.getWebSocketAutoResponseTimestamp=()=>null;
  assert(y.enter());
});

test('a missing API, bad times, ambiguous membership, wrong verifier or failed close stays blocked',()=>{
  for(const configure of [
    x=>x.ctx.getWebSockets=()=>[x.old,{readyState:1}],
    x=>x.old.deserializeAttachment().verifier='another',
    x=>x.old.deserializeAttachment().nodeId='another',
    x=>x.old.deserializeAttachment().lastFrameAt='1',
    x=>x.ctx.getWebSocketAutoResponseTimestamp=undefined,
    x=>x.ctx.getWebSocketAutoResponseTimestamp=()=>{throw Error('unavailable')},
    x=>x.ctx.getWebSocketAutoResponseTimestamp=()=>new Date(NaN),
    x=>x.ctx.getWebSocketAutoResponseTimestamp=()=>new Date(130000),
    x=>x.old.close=()=>{throw Error('failed')}, x=>x.old.close=()=>{}
  ]){
    const x=fixture();configure(x);
    assert.equal(x.enter(),false);
    assert.equal(x.old.readyState,1);
    assert.deepEqual(x.retired,[]);
  }
});

test('another connection appearing during retirement cannot be replaced',()=>{
  const x=fixture();
  x.old.close=()=>{x.old.readyState=3;x.ctx.getWebSockets=()=>[{readyState:1}];};
  assert.equal(x.enter(),false);
  assert.deepEqual(x.retired,[x.old]);
});
