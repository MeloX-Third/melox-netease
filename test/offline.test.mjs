import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
const plugin=vm.runInNewContext(readFileSync(new URL('../src/index.js',import.meta.url),'utf8')+'\nglobalThis.meloxPlugin');
test('fixed library operations preserve opaque IDs and cannot include session data',async()=>{
  const song='9007199254740993',playlist='222';
  for(const [input,op,payload] of [
    [{action:'favorite',song,value:false},'songLike',{trackId:song,like:false}],
    [{action:'member',song,playlist,value:true},'playlistTracks',{op:'add',pid:playlist,trackIds:`[${song}]`,imme:'true'}],
    [{action:'member',song,playlist,value:false},'playlistTracks',{op:'del',pid:playlist,trackIds:`[${song}]`,imme:'true'}],
    [{action:'create',name:'A "B"',value:true},'playlistCreate',{name:'A "B"',privacy:10}],
    [{action:'subscribe',playlist,value:true},'playlistSubscribe',{id:playlist,t:1}],
    [{action:'subscribe',playlist,value:false},'playlistUnsubscribe',{id:playlist}],
    [{action:'delete',playlist},'playlistDelete',{pid:playlist}]
  ]) {
    const result=await plugin.libraryMutation(input);
    assert.equal(result.operation,op);assert.deepEqual(JSON.parse(result.payload),payload);
  }
  for (const input of [{action:'member',song:'1,2',playlist,value:true},{action:'favorite',song,value:1},
    {action:'delete',playlist:2},{action:'post'}]) await assert.rejects(plugin.libraryMutation(input));
});
test('cloud, radio and room plans cannot contain media data or message content',async()=>{
  const cloud=await plugin.libraryMutation({action:'cloudPublish',song:'9007199254740993',token:'secret'});
  assert.deepEqual(JSON.parse(cloud.payload),{songid:'9007199254740993'});
  const msg=await plugin.libraryMutation({action:'message',user:'32',text:'private body'});
  assert.deepEqual(JSON.parse(msg.payload),{type:'text',userIds:'[32]'});
  const room=await plugin.libraryMutation({action:'roomCommand',room:'room:123',queue:['99']});
  assert.deepEqual(JSON.parse(room.payload),{roomId:'room:123'});
  await assert.rejects(plugin.libraryMutation({action:'roomJoin',room:'x',user:'5,6'}));
});
