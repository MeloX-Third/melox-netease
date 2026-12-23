import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const sandbox = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), sandbox);
const plugin = sandbox.meloxPlugin;
const host = handler => ({ http: { async request({ url }) {
  const address = new URL(url);
  assert.equal(address.origin, 'https://music.163.com');
  return { status: 200, body: JSON.stringify(handler(address)) };
} } });

test('search applies the capped page size consistently', async () => {
  const result = await plugin.search('音乐 & 测试', 2, 25, host(url => {
    assert.equal(url.pathname, '/api/cloudsearch/pc');
    assert.equal(url.searchParams.get('s'), '音乐 & 测试');
    assert.equal(url.searchParams.get('offset'), '20');
    assert.equal(url.searchParams.get('limit'), '20');
    return { code: 200, result: { songCount: 42, songs: [{ id: 123, name: 'Song', artists: [{ name: 'Artist' }] }] } };
  }));
  assert.equal(result.items[0].id, '123');
  assert.equal(result.pageSize, 25);
  assert.equal(result.hasMore, true);
});

test('lyrics retains millisecond offsets, translations and romanization', async () => {
  const result = await plugin.lyrics({ id: '123' }, host(() => ({
    lrc: { lyric: '[offset:100]\n[00:01.20]Line\n[00:02.20]null' },
    tlyric: { lyric: '[00:01.30]译文' },
    romalrc: { lyric: '[00:01.30]Roma' },
  })));
  assert.equal(result.lines.length, 1);
  assert.equal(result.lines[0].timeMs, 1300);
  assert.equal(result.lines[0].translation, '译文');
  assert.equal(result.lines[0].romanization, 'Roma');
});

test('preview markers survive and playback rejects unapproved media origins', async () => {
  const resolve = (url, info) => plugin.resolvePlayback({ id: '123' }, 'standard', host(() => ({
    data: [{ id: 123, code: 200, url, freeTrialInfo: info }],
  })));
  const result = await resolve('http://m7.music.126.net/sample.mp3', { start: 10, end: 40 });
  assert.equal(result.type, 'preview');
  assert.equal(result.durationMs, 30000);
  assert.equal((await resolve('https://example.org/sample.mp3')).type, 'unavailable');
  assert.equal((await resolve(null)).type, 'unavailable');
});

test('maps absolute YRC word times and keeps synchronized annotations', async () => {
  const result = await plugin.lyrics({ id: '123' }, host(url => {
    assert.equal(url.pathname, '/api/song/lyric/v1');
    return {code: 200, yrc: {lyric: '[1000,500](1000,200,0)你(1200,300,0)好'}, ytlrc: {lyric: '[00:01.00]Hello'}};
  }));
  const [line] = result.lines;
  assert.equal(line.translation, 'Hello');
  assert.deepEqual(JSON.parse(JSON.stringify(line.syllables)), [
    {text: '你', startTimeMs: 1000, endTimeMs: 1200}, {text: '好', startTimeMs: 1200, endTimeMs: 1500},
  ]);
});

test('public playlist detail preserves song order and caps upstream pages', async () => {
  const result = await plugin.playlistDetail('77', 2, 25, host(url => {
    if (url.pathname === '/api/v6/playlist/detail') {
      assert.equal(url.searchParams.get('n'), '0');
      return { code: 200, playlist: { id: 77, name: 'Playlist', trackIds: Array.from({ length: 22 }, (_, i) => ({id: i + 100})) } };
    }
    assert.equal(url.pathname, '/api/song/detail');
    assert.equal(url.searchParams.get('ids'), '[120,121]');
    return { code: 200, songs: [{id: 121, name: 'Second'}, {id: 120, name: 'First'}] };
  }));
  assert.equal(result.summary.id, '77');
  assert.deepEqual(Array.from(result.tracks.items, item => item.title), ['First', 'Second']);
  assert.equal(result.tracks.total, 22);
  assert.equal(result.tracks.hasMore, false);
});

test('rankings use the bounded large response and preserve chart order', async () => {
  const result = await plugin.rankings(2, 1, { http: { async request({ url, maxResponseBytes }) {
    assert.equal(new URL(url).pathname, '/api/toplist');
    assert.equal(maxResponseBytes, 98304);
    return { status: 200, body: JSON.stringify({ code: 200, list: [
      { id: 1, name: 'First' }, { id: 2, name: 'Second', updateFrequency: 'Daily' },
    ] }) };
  } } });
  assert.equal(result.total, 2);
  assert.equal(result.items[0].id, '2');
  assert.equal(result.items[0].subtitle, 'Daily');
  assert.equal(result.hasMore, false);
});

test('guest home preserves available sections when one endpoint fails', async () => {
  const result = await plugin.homeFeed(1, 1, 0, { http: { async request({ url }) {
    const path = new URL(url).pathname;
    if (path.endsWith('/newsong')) return { status: 503, body: '' };
    assert.equal(path, '/api/personalized/playlist');
    return { status: 200, body: JSON.stringify({ code: 200, result: [{ id: 42, name: 'Playlist' }] }) };
  } } });
  assert.equal(result.recommendedPlaylists[0].id, '42');
  assert.equal(result.newSongs.length, 0);
  assert.equal(result.rankings.length, 0);
});

test('artist detail pages use stable offsets and preserve linked collection identities', async () => {
  const result = await plugin.artistDetail('42', 2, 30, host(url => {
    if (url.pathname === '/api/artist/head/info/get') return { code: 200, data: { artist: { id: 42, name: 'Artist' } } };
    assert.equal(url.pathname, '/api/v1/artist/songs');
    assert.equal(url.searchParams.get('offset'), '10');
    return { code: 200, total: 33, more: true, songs: [{ id: 1, name: 'Track', ar: [{ id: 42, name: 'Artist' }], al: { id: 123, name: 'Album' } }] };
  }));
  assert.equal(result.summary.id, '42');
  assert.equal(result.tracks.items[0].artists[0].id, '42');
  assert.equal(result.tracks.items[0].album.id, '123');
  assert.equal(result.tracks.hasMore, true);
});

test('account status checks the imported cookie only through the host credential broker', async () => {
  const accountHost = (body, status = 200) => ({ account: { id: 'vault-account' }, http: { async request(request) {
    assert.equal(request.url, 'https://music.163.com/api/nuser/account/get');
    assert.equal(request.credential, 'active');
    assert.equal(request.headers.Cookie, undefined);
    return { status, body: JSON.stringify(body) };
  } } });
  assert.equal((await plugin.authenticationStatus({})).type, 'signedOut');
  const signedIn = await plugin.authenticationStatus(accountHost({ code: 200, account: { id: 42 }, profile: { userId: 42, nickname: 'Test' } }));
  assert.equal(signedIn.type, 'signedIn');
  assert.equal(signedIn.account.id, '42');
  assert.equal(signedIn.account.displayName, 'Test');
  const expired = await plugin.authenticationStatus(accountHost({ code: 200, account: null, profile: null }));
  assert.equal(expired.type, 'expired');
  assert.equal(expired.accountId, 'vault-account');
  assert.equal((await plugin.authenticationStatus(accountHost({}, 401))).type, 'expired');
  await assert.rejects(plugin.authenticationStatus(accountHost({}, 429)), { code: 'RATE_LIMITED' });
  await assert.rejects(plugin.authenticationStatus(accountHost({ code: 200, account: { id: 1 }, profile: { userId: 2, nickname: 'Mismatch' } })), { code: 'NETWORK_REQUEST_FAILED' });
});

test('personal playlists page from the verified account and reject unauthorized results', async () => {
  const routes = [];
  const accountHost = { account: { id: 'vault-local-id' }, http: { async request(request) {
    assert.equal(request.credential, 'active');
    const url = new URL(request.url);
    routes.push(url.pathname);
    if (url.pathname === '/api/nuser/account/get') {
      return { status: 200, body: JSON.stringify({ code: 200, account: { id: 42 }, profile: { userId: 42, nickname: 'Owner' } }) };
    }
    assert.equal(url.searchParams.get('uid'), '42');
    assert.equal(url.searchParams.get('offset'), '40');
    assert.equal(url.searchParams.get('limit'), '20');
    return { status: 200, body: JSON.stringify({ code: 200, more: true, playlist: [{ id: 500, name: 'Collection' }] }) };
  } } };
  const result = await plugin.userPlaylists(3, 100, accountHost);
  assert.deepEqual(routes, ['/api/nuser/account/get', '/api/user/playlist']);
  assert.equal(result.items[0].id, '500');
  assert.equal(result.pageSize, 100);
  assert.equal(result.hasMore, true);
  await assert.rejects(plugin.userPlaylists(1, 20, {}), { code: 'LOGIN_REQUIRED' });
  assert.equal(await plugin.accountSummary({}), null);
});

test('saved albums and followed artists use account authorization and preserve pagination', async () => {
  const accountHost = { account: { id: 'vault' }, http: { async request(request) {
    const url = new URL(request.url);
    assert.equal(request.credential, 'active');
    assert.equal(url.searchParams.get('offset'), '20');
    const artist = url.pathname === '/api/artist/sublist';
    assert.ok(artist || url.pathname === '/api/album/sublist');
    return { status: 200, body: JSON.stringify({ code: 200, hasMore: artist, data: [{ id: 7, name: 'Collection' }] }) };
  } } };
  assert.equal((await plugin.savedAlbums(2, 50, accountHost)).items[0].id, '7');
  assert.equal((await plugin.followedArtists(2, 50, accountHost)).hasMore, true);
  await assert.rejects(plugin.savedAlbums(1, 20, {}), { code: 'LOGIN_REQUIRED' });
});

test('playlist details preserve account authorization for private playlist reads', async () => {
  const routes = [];
  const accountHost = { account: { id: 'vault' }, http: { async request(request) {
    assert.equal(request.credential, 'active');
    const url = new URL(request.url);
    routes.push(url.pathname);
    const body = url.pathname === '/api/v6/playlist/detail'
      ? { code: 200, playlist: { id: 500, name: 'Private', trackIds: [{ id: 123 }] } }
      : { code: 200, songs: [{ id: 123, name: 'Song' }] };
    return { status: 200, body: JSON.stringify(body) };
  } } };
  const detail = await plugin.playlistDetail('500', 1, 20, accountHost);
  assert.deepEqual(routes, ['/api/v6/playlist/detail', '/api/song/detail']);
  assert.equal(detail.tracks.items[0].id, '123');
});

test('private library distinguishes a genuine empty page from a business rejection labelled success', async () => {
  const accountHost = body => ({account:{id:'local'}, http:{ async request({url}) {
    const path = new URL(url).pathname;
    if (path === '/api/nuser/account/get') return {status:200,body:JSON.stringify({
      code:200, account:{id:42}, profile:{userId:42,nickname:'Owner'}
    })};
    assert.equal(path,'/api/user/playlist');
    return {status:200,body:JSON.stringify(body)};
  }}});
  const result = await plugin.userPlaylists(1,20,accountHost({code:200,playlist:[],more:false}));
  assert.equal(result.items.length,0);
  assert.equal(result.hasMore,false);
  await assert.rejects(plugin.userPlaylists(1,20,accountHost({code:404,message:'成功',playlist:[],more:false})),
    {code:'NETWORK_REQUEST_FAILED'});
});

test('guest search distinguishes a changed response from zero matches', async () => {
  for (const result of ['opaque', null, { songCount: 5 }]) {
    await assert.rejects(plugin.search('test', 1, 5, host(() => ({ code: 200, result }))), { code: 'NETWORK_REQUEST_FAILED' });
  }
  const page = await plugin.search('test', 1, 5, host(() => ({ code: 200, result: { songCount: 0 } })));
  assert.equal(page.items.length, 0);
  assert.equal(page.hasMore, false);
});
