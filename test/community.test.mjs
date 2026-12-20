import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const ctx = {};
vm.runInNewContext(readFileSync(new URL('../src/index.js', import.meta.url),'utf8'),ctx);
const p=ctx.meloxPlugin;
function fixture(...rows) {
  const calls=[];
  return {calls,http:{async request(r) {calls.push(r);return {status:200,body:JSON.stringify({code:200,...rows.shift()})};}}};
}
const c={commentId:'123',content:'ok',time:321,user:{nickname:'U',avatarUrl:'https://other.example/a'}};
test('anonymous comments switch to time pagination and stop a repeated cursor', async()=>{
  const page={comments:[c],hotComments:[c],more:true};
  const host=fixture(page,page);
  const a=await p.trackComments('11',4999,0,20,host);
  assert.equal(a.nextOffset,5000);assert.equal(a.beforeTime,321);assert.equal(a.hasMore,true);
  assert.equal(a.comments[0].avatarUrl,undefined);assert.equal(a.hotComments.length,0);
  assert.equal(host.calls[0].credential,undefined);
  assert.equal((await p.trackComments('11',5000,321,20,host)).hasMore,false);
});
test('nested responses preserve parent and private wiki deduplicates lines',async()=>{
  const host=fixture({data:{comments:[c],ownerComment:c,hasMore:true}}, {data:{blocks:[{resources:[{uiElement:{mainTitle:{title:'A'},buttons:[{text:'A'}]}}]}]}});
  host.account={id:'a'};
  const page=await p.commentReplies('1','123',-1,20,host);
  assert.equal(page.owner.id,'123');assert.equal(page.nextTime,321);
  assert.deepEqual(Array.from((await p.trackWiki('1',host)).sections[0].lines),['A']);
  assert.ok(host.calls.every(r=>r.credential==='active'));
});
test('radio never requests guest data and heart mode restores repeated ordered ids',async()=>{
  const host=fixture({data:[{id:2},{id:1},{id:2}]},{songs:[{id:1,name:'one'},{id:2,name:'two'}]}, {data:[{id:3,name:'three'}]}, {data:{dailySongs:[{id:4,name:'four'}]}});
  await assert.rejects(p.recommendations('daily','','',30,host),e=>e.code==='LOGIN_REQUIRED');
  assert.equal(host.calls.length,0);host.account={id:'a'};
  assert.deepEqual(Array.from((await p.recommendations('heart','2','42',30,host)).items,x=>x.id),['2','1','2']);
  assert.equal((await p.recommendations('familiar','','',30,host)).items[0].id,'3');
  assert.match(host.calls[2].url,/mode=FAMILIAR/);
  assert.equal((await p.recommendations('daily','','',30,host)).items[0].id,'4');
});
const account={account:{id:99},profile:{userId:99,nickname:'name'}};
test('favorites never silently truncate at a stuck checkpoint',async()=>{
  const first={ids:[1,2],hasMore:true,checkPoint:'x'};
  const host=fixture(account,first,first);host.account={id:'a'};
  await assert.rejects(p.favoriteTrackIds(host),e=>e.code==='PLUGIN_ERROR');
  const other=fixture(account,first,{ids:[2,3],hasMore:false});other.account={id:'b'};
  assert.deepEqual(Array.from((await p.favoriteTrackIds(other)).ids),['1','2','3']);
  assert.match(other.calls[2].url,/checkPoint=x/);assert.ok(other.calls.every(r=>r.credential==='active'));
});
test('system playlist keeps type and owner, history keeps duplicates',async()=>{
  const song={data:{id:123,name:'title'}};
  const host=fixture(account,{playlist:[{id:4,name:'fav',creator:{userId:99,nickname:'N'},specialType:5,subscribed:false}],more:false},{data:{list:[song,song]}});
  host.account={id:'a'};
  const row=(await p.userPlaylists(1,20,host)).items[0];
  assert.equal(row.collectionType,5);assert.equal(row.creatorId,'99');assert.equal(row.isSubscribed,false);
  assert.equal((await p.recentTracks(100,host)).items.length,2);
});
