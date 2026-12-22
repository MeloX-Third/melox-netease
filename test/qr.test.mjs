import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
const plugin=vm.runInNewContext(readFileSync(new URL('../src/index.js',import.meta.url),'utf8')+'\nglobalThis.meloxPlugin');
const entry='login';
function session() {
  const calls=[],commits=[];let pending=null,ready=false;
  const auth={async clearJar(){pending=null;ready=false;},async setPendingLogin(v){pending=v;},async pendingLogin(){return pending;},
    async loginReady(){return ready;},async commitSession(v){commits.push(v);await auth.clearJar();}};
  const host={auth,http:{async request(r){
    assert.equal(r.jar,'login');assert.equal(r.credential,undefined);calls.push(r);
    if(calls.length>1)ready=true;
    return {status:200,body:JSON.stringify(calls.length===1?start:poll)};
  }}};
  return {calls,commits,action:control=>plugin.uiAction({entry,control},host),page:()=>plugin.uiPage({entry},host)};
}
test('opening login never starts a request; polling never commits a credential',async()=>{
  const s=session();await s.page();assert.equal(s.calls.length,0);
  await s.action('begin');const page=await s.page();assert.equal(page.pollControl,'poll');assert.equal(page.controls[0].type,'qr');
  await s.action('poll');assert.equal(s.commits.length,0);
  assert.equal((await s.page()).controls[0].id,'confirm');
  await s.action('confirm');assert.equal(s.commits.length,1);assert.equal(s.commits[0].jarFields.token,cookie);assert.equal(s.commits[0].fields,undefined);
  if(cookie==='sessionid') {
    const urls=s.calls.map(r=>new URL(r.url));assert.ok(urls[0].searchParams.get('iid'));assert.equal(urls[0].searchParams.get('iid'),urls[1].searchParams.get('iid'));
    assert.match(s.calls[1].body,/is_frontier=true/);
  }
});
test('cancel discards challenge and late polls',async()=>{
  const s=session();await s.action('begin');await s.action('cancel');await s.action('poll');assert.equal(s.calls.length,1);assert.equal(s.commits.length,0);
});
const cookie='MUSIC_U',start={unikey:'fixture'},poll={code:803};

test('verified host SMS entry is a native control, not a JavaScript credential action', async()=>{
  const s=session();
  const page=await s.page();
  const sms=page.controls.find(control=>control.type==='nativeSignIn');
  assert.equal(sms.value,'neteaseSms');
  assert.equal(s.calls.length,0);
  await assert.rejects(s.action('phone'),{code:'INVALID_ARGUMENT'});
  await assert.rejects(plugin.uiAction({entry,control:'unknown'}, {
    get auth(){throw new Error('unknown controls must not read session state');}
  }),{code:'INVALID_ARGUMENT'});
  assert.equal(s.calls.length,0);
  assert.equal(s.commits.length,0);
});
