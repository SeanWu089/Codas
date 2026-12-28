import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {newNodeId} from '../src/network-identity.js';
import {startDceWssMember} from '../src/dce-wss-member.js';

function fixture(t,receive){
  t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:100000});
  const ws=new EventEmitter(),sent=[],states=[];
  ws.readyState=1;
  ws.terminate=()=>{
    if(ws.readyState===3)return;
    ws.readyState=3;
    ws.emit('close');
  };
  ws.send=data=>{if(data!=='ping')sent.push(JSON.parse(data));};
  const member=startDceWssMember({
    issuer:'https://fixture.invalid',nodeId:newNodeId(),secret:'a'.repeat(64),
    service:{origin:'http://127.0.0.1:23456'},active:()=>true,openSocket:()=>ws,
    onState:s=>states.push(s),
    tpnReceiverFactory:receive?()=>({join:'{"type":"tpn-join"}',receive}):undefined
  });
  t.after(()=>member.stop());
  const emit=msg=>ws.emit('message',JSON.stringify(msg),false);
  emit({type:'ready',version:1,controlReads:1});
  return {ws,member,states,sent,emit,tick:ms=>t.mock.timers.tick(ms)};
}

test('a slow snapshot expires alone, with no lost command response or stale display reply',async t=>{
  let resume,calls=0;
  const gate=new Promise(resolve=>{resume=resolve;});
  const {member,ws,states,emit,sent,tick}=fixture(t,async msg=>{
    calls++;
    await gate;
    return JSON.stringify({type:'tpn-result',id:msg.id});
  });
  const id=randomUUID();
  emit({type:'tpn-call',id});
  const expired=assert.rejects(member.controlRead('snapshot'),/Control unavailable/);
  const first=sent.at(-1).id;
  tick(3999);
  ws.emit('message','pong',false);
  const proof=member.controlRead('verify-state');
  const proofId=sent.at(-1).id;
  tick(1);
  await expired;
  assert.deepEqual(states,['connected']);
  emit({type:'control-result',id:proofId,ok:true,result:{epoch:3}});
  assert.deepEqual(await proof,{epoch:3});
  resume();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  assert.deepEqual(sent.filter(x=>x.type==='tpn-result'),[{type:'tpn-result',id}]);
  const next=member.controlRead('snapshot'),second=sent.at(-1).id;
  assert.notEqual(second,first);
  emit({type:'control-result',id:first,ok:true,result:{epoch:2}});
  emit({type:'control-result',id:second,ok:true,result:{epoch:3}});
  assert.deepEqual(await next,{epoch:3});
  tick(4000);
  assert.deepEqual(states,['connected']);
});

test('repeated snapshot timeouts release read slots and do not extend heartbeat life',async t=>{
  const {member,states,tick,sent}=fixture(t);
  for(let n=0;n<13;n++){
    const expired=assert.rejects(member.controlRead('snapshot'),/Control unavailable/);
    // Hit the 15 s heartbeat checks exactly, including the 45 s boundary.
    for(let second=0;second<4;second++)tick(1000);
    await expired;
  }
  assert.deepEqual(states,['connected']);
  assert.equal(sent.filter(frame=>frame.action==='snapshot').length,13);
  tick(8000);
  assert.deepEqual(states,['connected','disconnected']);
  assert.equal(member.controlRead('snapshot'),undefined);
});

for(const action of ['status','verify-state','owner-current']){
  test(action+' timeout still disconnects and rejects concurrent reads',async t=>{
    const {member,states,tick}=fixture(t);
    const expired=assert.rejects(member.controlRead(action),/Control unavailable/);
    tick(3999);
    assert.deepEqual(states,['connected']);
    const pending=assert.rejects(member.controlRead('snapshot'),/Control unavailable/);
    tick(1);
    await Promise.all([expired,pending]);
    assert.deepEqual(states,['connected','disconnected']);
    assert.equal(member.controlRead(action),undefined);
  });
}
