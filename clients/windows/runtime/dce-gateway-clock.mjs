import {setTimeout as wait} from 'node:timers/promises';

// A Windows clock can drift further than the entire direct-call window.
// Each authenticated response dates an instant between send and receive.
// HTTP Date has one-second resolution. Intersect the possible intervals,
// then use the upper edge so the estimate cannot extend a task deadline.
export function windowsGatewayClock({sample,tick=()=>performance.now(),wall=Date.now,pause=wait}) {
  let anchor,refreshing,retryAt=0,last=0;
  const valid=(t)=>anchor&&t>=anchor.at&&t-anchor.at<900000&&
    Math.abs((wall()-anchor.wall)-(t-anchor.at))<1000;
  const ready=()=>!!valid(tick());
  const now=()=>{
    if(!anchor)throw Error('DCE_CLOCK_UNVERIFIED');
    const t=tick(),age=Math.max(0,t-anchor.at);
    // Allow 200 parts per million of oscillator error between samples.
    last=Math.max(last,Math.ceil(t+anchor.upper+age*0.0002));
    return last;
  };
  async function update(){
    const began=tick(),local=wall();
    let lower=-Infinity,upper=Infinity,n=0;
    for(let i=0;i<7;i++){
      const before=tick(),date=await sample(),after=tick();
      if(!Number.isSafeInteger(date)||date%1000!==0||after<before||
         Math.abs(wall()-date)>30000||Math.abs((wall()-local)-(after-began))>=1000)
        throw Error('DCE_CLOCK_UNVERIFIED');
      if(after-before<=1200){
        lower=Math.max(lower,date-after-10);
        upper=Math.min(upper,date+1000-before+10);
        if(upper<lower)throw Error('DCE_CLOCK_UNVERIFIED');
        n++;
        if(n>=3&&upper-lower<=600)break;
      }
      if(i<6){
        // Aim near a second boundary so repeated samples with similar
        // round-trip times still narrow both sides of the interval.
        const predicted=after+(after-before)/2+(lower+upper)/2;
        const delay=n?(1000-Math.floor(predicted)%1000)%1000:100;
        await pause(Math.max(20,delay));
      }
    }
    if(n<3||upper-lower>850||tick()-began>11000)throw Error('DCE_CLOCK_UNVERIFIED');
    anchor={at:tick(),wall:wall(),upper};
  }
  function refresh(){
    if(refreshing)return refreshing;
    const t=tick();
    if(t<retryAt||valid(t)&&t-anchor.at<240000)return Promise.resolve(ready());
    refreshing=update().then(()=>true,()=>{
      retryAt=tick()+60000;
      return ready();
    }).finally(()=>{refreshing=null;});
    return refreshing;
  }
  return Object.freeze({now,ready,refresh});
}

// Use only the selected member's HTTPS issuer and the existing authenticated
// status read. Never derive time from the payload of an incoming task.
export async function syncWindowsGatewayClock({selected,fetchFn=fetch}){
  const {directory,verify:verifyPrivateDirectory,profile,pin}=selected;
  if(profile.workspaceAuthorizationMode!=='owner-v2'||profile.endpoint!==pin.endpoint||
     profile.publicIssuer!==pin.endpoint||profile.transport!=='shared-wss-v1'||
     !['device.private.json','production-enrollment.private.json'].includes(profile.enrollmentFile))
    throw Error('DCE_PROFILE_UNVERIFIED');
  const {createDcePrivateStorage}=await import('./network-router/src/dce-private-storage.js');
  const {createDceHttpClient}=await import('./network-router/src/dce-http-client.js');
  const {readFile}=await import('node:fs/promises');
  const {join}=await import('node:path');
  const path=join(directory,profile.enrollmentFile);
  await createDcePrivateStorage({directory,verifyPrivateDirectory}).checkFile(path,4096);
  const enrollment=JSON.parse(await readFile(path,'utf8'));
  if(enrollment.nodeId!==pin.nodeId)throw Error('DCE_PROFILE_UNVERIFIED');
  const url=pin.endpoint+'/v2/status';
  let stamp;
  const client=createDceHttpClient({endpoint:pin.endpoint,nodeId:pin.nodeId,secret:enrollment.authToken,
    timeoutMs:3500,readAttempts:1,fetchFn:async (target,options)=>{
      if(target!==url||options.redirect!=='error')throw Error('DCE_CLOCK_UNVERIFIED');
      const res=await fetchFn(url,{...options,cache:'no-store'});
      const age=res.headers.get('age');
      if(res.ok&&res.url===url&&!res.redirected&&(age===null||age==='0'))stamp=Date.parse(res.headers.get('date'));
      return res;
    }});
  const clock=windowsGatewayClock({sample:async()=>{
    stamp=undefined;
    const s=await client.request('status');
    if(s?.protocol!==2||s.networkId!==pin.networkId||s.ownerId!==pin.ownerId||
       !Array.isArray(s.acknowledged)||!s.acknowledged.includes(pin.nodeId)||s.pending)
      throw Error('DCE_PROFILE_UNVERIFIED');
    return stamp;
  }});
  if(!await clock.refresh())throw Error('DCE_CLOCK_UNVERIFIED');
  return clock;
}
