import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
const plugin=vm.runInNewContext(readFileSync(new URL('../src/index.js',import.meta.url),'utf8')+'\nglobalThis.meloxPlugin');
function upstream(body,account) {
  const calls=[];
  return {calls,account,http:{async request(r){calls.push(r);return {status:200,body:JSON.stringify({code:200,...body})};}}};
}
const page={offset:0,limit:2,ascending:false};
test('cloud listing is credential-bound and uses cloud IDs separate from playable song IDs',async()=>{
  const auth=upstream({count:1,hasMore:false,size:228,maxSize:1024,data:[{songId:'9007199254740993',fileSize:228,bitrate:128000,addTime:10,simpleSong:{id:42,name:'Audio'}}]}, {id:'slot'});
  const result=await plugin.cloudTracks({...page,mode:'cloud'},auth);
  assert.equal(auth.calls[0].credential,'active');assert.equal(result.usedBytes,228);
  assert.equal(result.items[0].id,'9007199254740993');assert.equal(result.items[0].track.id,'42');
  const guest=upstream({});await assert.rejects(plugin.cloudTracks({...page,mode:'cloud'},guest));
  assert.equal(guest.calls.length,0);
});
test('podcast episodes keep playback ID, host, duration and parent; wrong parent is rejected',async()=>{
  const program={id:33,name:'Episode',duration:51700,radio:{id:1,name:'Channel'},dj:{userId:8,nickname:'DJ'},mainSong:{id:123,name:'Raw'}};
  const input={...page,mode:'episodes',id:'1'};
  const data=await plugin.podcastEpisodes(input,upstream({programs:[program],more:false,count:1}));
  assert.equal(data.items[0].track.id,'123');assert.equal(data.items[0].track.title,'Episode');
  assert.equal(data.items[0].host.title,'DJ');assert.equal(data.items[0].podcastId,'1');
  await assert.rejects(plugin.podcastEpisodes({...input,id:'2'},upstream({programs:[program]})));
  await assert.rejects(plugin.podcastEpisodes(input,upstream({programs:[program],more:true})));
});
