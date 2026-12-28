import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {createWindowsPrivateDirectoryAdapter} from '../network-state-acl.mjs';

// Elevated CI runners still verify the actual descriptor of each child.
test('session inspection re-reads ACLs for every operation, including same-list changes',
  {skip:process.platform!=='win32'},async t=>{
    const root=await mkdtemp(path.join(process.cwd(),'codas-session-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const appFolder='CodasDceBeta20261221';
    const options={appFolder,environment:{...process.env,LOCALAPPDATA:root},isolatedBeta:true,batchRead:true};
    const target=path.join(root,appFolder,'network-v2');
    const cold=createWindowsPrivateDirectoryAdapter(options);
    await cold(target,{create:true});
    const reader=createWindowsPrivateDirectoryAdapter({...options,sessionReader:true});
    const file=path.join(target,'safe [test].json');
    await writeFile(file,'{}');
    await reader(target,{create:false});
    const measure=async check=>{
      const samples=[];
      for(let i=0;i<6;i++){
        const t0=performance.now();
        await check(target,{create:false});
        samples.push(Math.round(performance.now()-t0));
      }
      return samples;
    };
    const before=await measure(cold);
    const warm=await measure(reader);
    console.log('ACL_TIMING',JSON.stringify({before,warm}));
    await Promise.all([reader(target,{create:false}),reader(target,{create:false})]);
    await writeFile(path.join(target,'new.json'),'{}');
    await reader(target,{create:false});
    await reader(target,{create:false});
    const icacls=path.join(process.env.SystemRoot,'System32','icacls.exe');
    execFileSync(icacls,[file,'/grant','*S-1-5-32-545:R'],{windowsHide:true,stdio:'ignore'});
    await assert.rejects(reader(target,{create:false}),/PRIVATE_STATE_ACL_REQUIRED/);
    await assert.rejects(reader(target,{create:false}),/PRIVATE_STATE_ACL_REQUIRED/);
    assert.equal(await readFile(file,'utf8'),'{}');
    await assert.rejects(reader(root,{create:false}),/PRIVATE_STATE_ACL_REQUIRED/);
  });
