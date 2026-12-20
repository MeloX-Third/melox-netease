import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), context);
const plugin = context.meloxPlugin;
test('download uses the download endpoint, never a player URL, and preserves actual level', async () => {
  let row={id:123,code:200,level:'exhigh',br:320000,type:'mp3',url:'https://m7.music.126.net/a.mp3'};
  let calls=0;
  const host={account:{id:'local'},http:{request:async r=>{
    calls++;
    const u=new URL(r.url);
    assert.equal(u.pathname,'/api/song/enhance/download/url/v1');assert.equal(u.searchParams.get('level'),'sky');
    assert.equal(u.searchParams.get('immerseType'),'c51');assert.equal(r.credential,'active');
    return {status:200,body:JSON.stringify({code:200,data:row})};
  }}};
  const resolve=extra=>plugin.resolveDownload({id:'123',durationMs:210000,...extra},'immersive',host);
  assert.equal((await resolve({availability:'previewOnly'})).type,'unavailable');assert.equal(calls,0);
  assert.equal((await resolve()).actualQuality,'high');
  row.time=30000;assert.equal((await resolve()).type,'unavailable');
  row.time=210000;row.id=124;assert.equal((await resolve()).type,'unavailable');
  row.id=123;row.freeTrialInfo={};assert.equal((await resolve()).type,'unavailable');assert.equal(calls,4);
});
