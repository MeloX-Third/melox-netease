import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const input = JSON.parse(readFileSync(new URL('./ranking-snapshot-fixture.json', import.meta.url), 'utf8'));
const plugin = vm.runInNewContext(source + '\nglobalThis.meloxPlugin', {},
  { contextCodeGeneration:{strings:false,wasm:false} });
const copyJson = value => JSON.parse(JSON.stringify(value));
const expectedRequest = {
  url:'https://music.163.com/api/toplist',
  headers:{Referer:'https://music.163.com/','User-Agent':'Mozilla/5.0',Accept:'application/json'},
  maxResponseBytes:96*1024,
};

async function rankings(data, page=1, size=100, status=200) {
  const calls=[];
  const host = {
    get account() { throw new Error('Public rankings must not inspect a selected account'); },
    http:{async request(req) {
      calls.push(copyJson(req));
      assert.deepEqual(calls[0], expectedRequest);
      assert.equal(req.credential, undefined);
      return {status, body:JSON.stringify(data)};
    }},
  };
  try { return copyJson(await plugin.rankings(page, size, host)); }
  finally { assert.deepEqual(calls,[expectedRequest]); }
}

test('one public request adds only optional native-equivalent items, preserving the ordinary page', async () => {
  const result = await rankings(input);
  const {rankingSnapshot, ...ordinary} = result;
  assert.deepEqual(ordinary, {items:[
    {id:'1108',title:'第一榜',artworkUrl:'https://p1.music.126.net/fixture.png',subtitle:'每周更新'},
    {id:'9007199254740993',title:'精确 ID 榜',artworkUrl:'https://p2.music.126.net/fixture2.png',subtitle:'每天更新'},
    {id:'1108',title:'保留重复的排名'},
  ],page:1,pageSize:100,total:3,hasMore:false});
  assert.deepEqual(rankingSnapshot.items.map(({ranking}) => ranking.id),
    ['1108','1109','9007199254740993','1108']);
  assert.equal(rankingSnapshot.total,4);
  assert.equal(rankingSnapshot.complete,true);
  assert.equal(rankingSnapshot.version,1);
  assert.deepEqual(rankingSnapshot.items[0].playlist, {
    id:'1108',title:'第一榜',description:'原榜描述',trackCount:77,playCount:199,creatorId:'120',
    creatorName:'榜单编者',collectionType:0,isSubscribed:false,artworkUrl:'https://p1.music.126.net/fixture.png',
  });
  assert.equal(rankingSnapshot.items[1].playlist.title,'未命名歌单');
  assert.equal(rankingSnapshot.items[1].playlist.playCount,0);
  assert.equal(rankingSnapshot.items[2].playlist.creatorId,'9223372036854775807');
  assert.equal(rankingSnapshot.items[2].playlist.creatorName,'  编者  ');
  assert.equal(rankingSnapshot.items[2].playlist.artworkUrl,'https://p2.music.126.net/fixture2.png');
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=128*1024);
});

test('ordinary paging and upstream error classification are unchanged', async () => {
  const first=await rankings(input,1,1), second=await rankings(input,2,1);
  assert.equal(first.items[0].id,'1108');
  assert.equal(second.items[0].id,'9007199254740993');
  assert.equal(first.hasMore,true);
  assert.equal(second.hasMore,true);
  assert.equal(first.rankingSnapshot,undefined);
  assert.equal(second.rankingSnapshot,undefined);
  assert.equal((await rankings(input,2,100)).rankingSnapshot,undefined);
  await assert.rejects(rankings(input,1,100,429),{code:'RATE_LIMITED'});
  await assert.rejects(rankings(input,1,100,401),{code:'LOGIN_REQUIRED'});
  await assert.rejects(rankings(input,1,100,503),{code:'NETWORK_REQUEST_FAILED'});
});

test('unowned, malformed, unsafe or partial data never emits a partial snapshot', async () => {
  const corruptions=[
    data=>{delete data.list[1].creator;},
    data=>{data.list[1].creator.userId='9223372036854775808';},
    data=>{data.list[2].id=9007199254740992;},
    data=>{data.list[2].coverUrl='https://elsewhere.invalid/image.png';},
    data=>{data.list[2].coverUrl='https://p1.music.126.net/%ZZ';},
    data=>{data.list[0].subscribed='false';},
    data=>{data.list[0].trackCount='1.7';},
    data=>{data.list[0].description={text:'unrepresentable'};},
    data=>{data.list.push(null); data.total++;},
    data=>{data.total++;},
    data=>{data.hasMore=true;},
  ];
  for (const corrupt of corruptions) {
    const bad=structuredClone(input);
    corrupt(bad);
    const result=await rankings(bad);
    assert.equal(result.rankingSnapshot,undefined);
    assert.ok(Array.isArray(result.items));
  }
});

test('caps are all-or-none, and an explicitly empty list is complete', async () => {
  const row=input.list[0];
  const exactly=await rankings({code:200,list:Array.from({length:100},()=>row)});
  assert.equal(exactly.rankingSnapshot.items.length,100);
  const tooMany=await rankings({code:200,list:Array.from({length:101},()=>row)});
  assert.equal(tooMany.items.length,100);
  assert.equal(tooMany.hasMore,true);
  assert.equal(tooMany.rankingSnapshot,undefined);
  const overBudget=await rankings({code:200,list:Array.from({length:11},()=>({...row,description:'字'.repeat(4096)}))});
  assert.equal(overBudget.rankingSnapshot,undefined);
  assert.deepEqual((await rankings({code:200,list:[]})).rankingSnapshot,
    {version:1,complete:true,total:0,items:[]});
});
