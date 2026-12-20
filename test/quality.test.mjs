import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), context);
const plugin = context.meloxPlugin;
const track = {id:'9007199254740993',durationMs:210000};
const audio = {id:track.id,code:200,level:'lossless',type:'flac',br:800000,url:'https://m7.music.126.net/a.flac',time:210000,expi:60};
const json = (body,status=200) => ({status,body:JSON.stringify(body)});
const active = handler => ({account:{id:'opaque-vault-account'},http:{async request(req) {
  const url = new URL(req.url);
  assert.equal(url.origin,'https://music.163.com');
  assert.equal(req.credential,'active');
  assert.equal(req.headers.Cookie,undefined);
  return handler(url);
}}});

test('authorized advanced negotiation reports the lower tier actually returned for the same song', async()=>{
  const levels=[];
  const result=await plugin.resolvePlayback(track,'immersive',active(url=>{
    assert.equal(url.pathname,'/api/song/enhance/player/url/v1');
    assert.equal(url.searchParams.get('ids'),`[${track.id}]`);
    const level=url.searchParams.get('level'); levels.push(level);
    if(level==='sky') {
      assert.equal(url.searchParams.get('immerseType'),'c51');
      return json({code:200,data:[{...audio,freeTrialInfo:{start:0,end:30}}]});
    }
    return json({code:200,data:[audio]});
  }));
  assert.deepEqual(levels,['sky','jyeffect']);
  assert.equal(result.type,'playable');
  assert.equal(result.actualQuality,'lossless');
  assert.equal(result.bitrate,800000);
  assert.ok(result.expiresAtEpochMs>Date.now());
});

test('endpoint compatibility and host cap never drop the active account', async()=>{
  const paths=[];
  const mock=active(url=>{
    paths.push(url.pathname);
    if(url.pathname.endsWith('/v1')) return json({},404);
    assert.equal(url.searchParams.get('br'),'320000');
    return json({data:[{...audio,level:'exhigh',type:'mp3',br:320000,url:'https://m7.music.126.net/a.mp3'}]});
  });
  assert.equal((await plugin.resolvePlayback(track,'master',mock)).actualQuality,'high');
  assert.deepEqual(paths,['/api/song/enhance/player/url/v1','/api/song/enhance/player/url']);
  paths.length=0;
  assert.equal((await plugin.resolvePlayback({...track,neteaseMaxQuality:'high'},'master',mock)).actualQuality,'high');
  assert.deepEqual(paths,['/api/song/enhance/player/url']);
});

test('entitlement failures, wrong IDs and ambiguous rows cannot become a media URL', async()=>{
  let calls=0;
  const denied=await plugin.resolvePlayback(track,'lossless',active(()=>{calls++;return json({code:403});}));
  assert.equal(denied.type,'loginRequired'); assert.equal(calls,1);
  const mismatch=await plugin.resolvePlayback(track,'lossless',active(()=>json({code:200,data:[{...audio,id:'123'}]})));
  assert.equal(mismatch.type,'unavailable');
  await assert.rejects(plugin.resolvePlayback(track,'lossless',active(()=>json({code:200,data:[audio,audio]}))),{code:'CONFLICT'});
});

test('downloads reject trial privilege and do not infer Hi-Res from the requested tier', async()=>{
  const call = row => plugin.resolveDownload(track,'hiResolution',active(url=>{
    assert.equal(url.pathname,'/api/song/enhance/download/url/v1');
    return json({code:200,data:row});
  }));
  assert.equal((await call({...audio,freeTrialPrivilege:{userConsumable:true}})).type,'unavailable');
  assert.equal((await call({...audio,type:'mp3',br:320000,level:'hires'})).actualQuality,'high');
  assert.equal((await call({...audio,level:undefined})).actualQuality,'lossless');
});
