/* SPDX-License-Identifier: GPL-3.0-only */
(() => {
  const origin = 'https://music.163.com';
  const headers = { Referer: `${origin}/`, 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' };
  const mediaHosts = new Set(['m7.music.126.net', 'm8.music.126.net', 'm10.music.126.net']);
  const artworkHosts = new Set(['p1.music.126.net', 'p2.music.126.net']);
  const fail = code => { throw { code }; };
  const endpointMissing = Symbol('endpointMissing');

  function id(value) {
    const candidate = typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : '';
    return /^[1-9][0-9]{0,19}$/.test(candidate) ? candidate : null;
  }

  function permittedUrl(value, hosts) {
    if (typeof value !== 'string' || value.length > 4096) return;
    const match = /^https?:\/\/([a-z0-9.-]+)(\/[^\s\\#]+)$/i.exec(value);
    if (match && hosts.has(match[1].toLowerCase())) return `https://${match[1].toLowerCase()}${match[2]}`;
  }

  async function request(host, path, params, maxResponseBytes, authenticated = false, allowMissing = false) {
    const query = Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
    const response = await host.http.request({ url: `${origin}${path}${query ? `?${query}` : ""}`, headers,
      ...(maxResponseBytes ? { maxResponseBytes } : {}), ...(authenticated ? { credential: "active" } : {}) });
    if (response.status === 429) fail('RATE_LIMITED');
    if (response.status === 401 || response.status === 403) fail('LOGIN_REQUIRED');
    if (allowMissing && [404,405,501].includes(response.status)) return endpointMissing;
    if (response.status < 200 || response.status >= 300) fail('NETWORK_REQUEST_FAILED');
    try { return JSON.parse(response.body); } catch (_) { fail('NETWORK_REQUEST_FAILED'); }
  }

  const label = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
  function artistRef(row) {
    const name = label(row?.name, 512);
    const resource = id(row?.id);
    return name ? { name, ...(resource ? { id: resource } : {}) } : null;
  }

  function track(row) {
    const resource = id(row?.id);
    const title = label(row?.name, 1024);
    if (!resource || !title) return null;
    const artists = (row.ar ?? row.artists ?? []).slice(0, 32)
      .map(artistRef).filter(Boolean);
    const album = row.al ?? row.album;
    const albumId = id(album?.id);
    const albumName = label(album?.name, 1024);
    const artworkUrl = permittedUrl(album?.picUrl ?? album?.blurPicUrl, artworkHosts);
    const durationMs = row.dt ?? row.duration;
    return { id: resource, title, artists: artists.length ? artists : [{ name: '未知歌手' }],
      ...(albumName ? { album: { name: albumName, ...(albumId ? { id: albumId } : {}) } } : {}), ...(artworkUrl ? { artworkUrl } : {}),
      ...(Number.isInteger(durationMs) && durationMs > 0 && durationMs <= 86400000 ? { durationMs } : {}) };
  }

  function lrc(raw) {
    const rows = [];
    if (typeof raw !== 'string') return rows;
    const offset = Number(/^\[offset:([+-]?\d+)\]/im.exec(raw)?.[1] ?? 0);
    for (const row of raw.split(/\r?\n/)) {
      const prefix = /^(?:\[\d{1,4}:\d{2}(?:\.\d{1,3})?\])+/.exec(row)?.[0];
      if (!prefix) continue;
      const text = label(row.slice(prefix.length), 4096);
      if (!text || /^(?:null|\/\/)$/i.test(text)) continue;
      for (const stamp of prefix.matchAll(/\[(\d+):(\d{2})(?:\.(\d{1,3}))?\]/g)) {
        const timeMs = Math.max(0, (+stamp[1] * 60 + +stamp[2]) * 1000 + Number((stamp[3] ?? '').padEnd(3, '0')) + offset);
        if (timeMs <= 86400000) rows.push({ timeMs, text });
      }
    }
    return rows.sort((a, b) => a.timeMs - b.timeMs).slice(0, 2000);
  }

  function yrc(raw) {
    if (typeof raw !== 'string') return [];
    const lines = [];
    let wordCount = 0;
    for (const line of raw.split(/\r?\n/)) {
      const match = /^\[(\d+),(\d+)\](.*)$/.exec(line);
      if (!match) continue;
      const timeMs = Number(match[1]);
      let durationMs = Number(match[2]);
      if (timeMs > 86400000 || durationMs > 86400000 - timeMs) continue;
      const content = match[3];
      const markers = [...content.matchAll(/\((\d+),(\d+),\d+\)/g)];
      const text = label(content.replace(/\(\d+,\d+,\d+\)/g, ''), 4096);
      if (!text || /^(?:null|\/\/)$/i.test(text)) continue;
      const syllables = [];
      let previousStart = timeMs;
      for (const [index, marker] of markers.entries()) {
        const startTimeMs = Number(marker[1]);
        const endTimeMs = startTimeMs + Math.max(1, Number(marker[2]));
        const part = content.slice(marker.index + marker[0].length, markers[index + 1]?.index);
        if (!part || startTimeMs < previousStart || endTimeMs > 86400000) continue;
        previousStart = startTimeMs;
        durationMs = Math.max(durationMs, endTimeMs - timeMs);
        syllables.push({ text: part.slice(0, 4096), startTimeMs, endTimeMs });
      }
      const timed = syllables.length > 0 && syllables.length <= 512 && wordCount + syllables.length <= 8000;
      if (timed) wordCount += syllables.length;
      lines.push({ timeMs, durationMs, text, ...(timed ? { syllables } : {}) });
    }
    return lines.sort((a, b) => a.timeMs - b.timeMs).slice(0, 2000);
  }

  function lyricResult(data) {
    const precise = yrc(data?.yrc?.lyric);
    const lines = precise.some(line => line.syllables) ? precise : lrc(data?.lrc?.lyric);
    const annotations = (primary, fallback) => new Map([
      ...lrc(fallback), ...lrc(primary), ...yrc(primary),
    ].map(row => [row.timeMs, row.text]));
    const translation = annotations(data?.ytlrc?.lyric, data?.tlyric?.lyric);
    const romanization = annotations(data?.yromalrc?.lyric, data?.romalrc?.lyric);
    const result = lines.map(row => ({ ...row,
      ...(translation.has(row.timeMs) ? { translation: translation.get(row.timeMs) } : {}),
      ...(romanization.has(row.timeMs) ? { romanization: romanization.get(row.timeMs) } : {}),
    }));
    return { lines: encodeURIComponent(JSON.stringify(result)).replace(/%[A-F0-9]{2}/g, 'x').length > 120 * 1024
      ? result.map(({ syllables, ...line }) => line) : result };
  }

  const emptyPage = (page, pageSize) => ({ items: [], page, pageSize, total: 0, hasMore: false });

  function playlistSummary(row) {
    const resource = id(row?.id);
    const title = label(row?.name, 1024);
    if (!resource || !title) return null;
    const artworkUrl = permittedUrl(row.coverImgUrl ?? row.picUrl ?? row.coverUrl, artworkHosts);
    const creatorName=label(row.creator?.nickname,512),creatorId=id(row.creator?.userId);
    const description=label(row.description,4096)||label(row.copywriter,4096);
    return { id: resource, title, ...(artworkUrl ? { artworkUrl } : {}),
      ...(creatorName?{creatorName}:{}),...(creatorId?{creatorId}:{}),...(description?{description}:{}),
      ...(Number.isSafeInteger(row.specialType)&&row.specialType>=0?{collectionType:row.specialType}:{}),
      ...(Number.isSafeInteger(row.playCount)&&row.playCount>=0?{playCount:row.playCount}:{}),
      ...(typeof row.subscribed==='boolean'?{isSubscribed:row.subscribed}:{}),
      ...(Number.isSafeInteger(row.trackCount) && row.trackCount >= 0 ? { trackCount: row.trackCount } : {}) };
  }

  async function playlistPage(host, query, page, pageSize) {
    const limit = Math.min(pageSize, 20);
    const offset = (page - 1) * limit;
    const data = query === null
      ? await request(host, '/api/playlist/list', { cat: '全部', order: 'hot', limit, offset })
      : await request(host, '/api/search/get/web', { s: query, type: 1000, limit, offset });
    if (data?.code !== 200) fail('NETWORK_REQUEST_FAILED');
    const rows = query === null ? data.playlists : data.result?.playlists;
    const entries = Array.isArray(rows) ? rows.slice(0, limit) : [];
    const total = query === null ? data.total : data.result?.playlistCount;
    const known = Number.isSafeInteger(total) && total >= 0;
    return { items: entries.map(playlistSummary).filter(Boolean), page, pageSize,
      ...(known ? { total } : {}), hasMore: entries.length > 0 && (known ? offset + entries.length < total : entries.length === limit) };
  }

  async function playlistDetail(value, page, pageSize, host, authenticated = false) {
    const resource = id(value);
    if (!resource) fail('INVALID_ARGUMENT');
    const response = await request(host, '/api/v6/playlist/detail', { id: resource, n: 0, s: 0 }, 96 * 1024, authenticated);
    if (authenticated && [301, 401, 403].includes(response?.code)) fail('LOGIN_REQUIRED');
    const playlist = response?.playlist;
    const summary = playlistSummary(playlist);
    if (response?.code !== 200 || summary?.id !== resource) fail('NOT_FOUND');
    const songIds = Array.isArray(playlist.trackIds) ? playlist.trackIds : [];
    const limit = Math.min(pageSize, 20);
    const offset = (page - 1) * limit;
    const selected = songIds.slice(offset, offset + limit).map(entry => id(entry?.id)).filter(Boolean);
    const tracks = emptyPage(page, pageSize);
    tracks.total = songIds.length;
    tracks.hasMore = offset + limit < songIds.length;
    if (selected.length) {
      const songs = await request(host, '/api/song/detail', { ids: `[${[...new Set(selected)].join(',')}]` }, undefined, authenticated);
      if (songs?.code !== 200) fail('NETWORK_REQUEST_FAILED');
      const mapped = new Map((Array.isArray(songs.songs) ? songs.songs : []).map(track).filter(Boolean).map(item => [item.id, item]));
      tracks.items = selected.map(songId => mapped.get(songId)).filter(Boolean);
    }
    return { summary, tracks };
  }

  function albumSummary(row) {
    const resource = id(row?.id);
    const title = label(row?.name, 1024);
    if (!resource || !title) return null;
    const artworkUrl = permittedUrl(row.picUrl, artworkHosts);
    const artists = (row.artists ?? (row.artist ? [row.artist] : [])).slice(0, 32).map(artistRef).filter(Boolean);
    const releaseDate = Number.isSafeInteger(row.publishTime) && row.publishTime > 0 && row.publishTime <= 253402300799999
      ? new Date(row.publishTime).toISOString().slice(0, 10) : undefined;
    return { id: resource, title, artists, ...(artworkUrl ? { artworkUrl } : {}),
      ...(releaseDate ? { releaseDate } : {}),
      ...(Number.isSafeInteger(row.size) && row.size >= 0 ? { trackCount: row.size } : {}) };
  }

  function artistSummary(row) {
    const reference = artistRef(row);
    if (!reference?.id) return null;
    const artworkUrl = permittedUrl(row.cover ?? row.picUrl ?? row.img1v1Url, artworkHosts);
    const description = label(row.briefDesc, 1024);
    return { ...reference, ...(artworkUrl ? { artworkUrl } : {}), ...(description ? { description } : {}),
      ...(Number.isSafeInteger(row.musicSize) && row.musicSize >= 0 ? { songCount: row.musicSize } : {}),
      ...(Number.isSafeInteger(row.albumSize) && row.albumSize >= 0 ? { albumCount: row.albumSize } : {}) };
  }

  async function searchCollections(query, page, pageSize, host, type, key, countKey, summary) {
    if (!query.trim()) return emptyPage(page, pageSize);
    const limit = Math.min(pageSize, 12);
    const offset = (page - 1) * limit;
    const data = await request(host, '/api/search/get', { s: query.trim(), type, limit, offset });
    if (data?.code !== 200 || typeof data.result !== 'object' || !data.result) fail('NETWORK_REQUEST_FAILED');
    const rows = Array.isArray(data.result[key]) ? data.result[key].slice(0, limit) : [];
    const total = data.result[countKey];
    const known = Number.isSafeInteger(total) && total >= 0;
    return { items: rows.map(summary).filter(Boolean), page, pageSize,
      ...(known ? { total } : {}), hasMore: rows.length > 0 && (known ? offset + rows.length < total : rows.length === limit) };
  }

  async function authenticationStatus(host) {
    if (!host.account) return { type: 'signedOut' };
    const expired = { type: 'expired', accountId: host.account.id };
    let data;
    try {
      data = await request(host, '/api/nuser/account/get', {}, undefined, true);
    } catch (error) {
      if (error?.code === 'LOGIN_REQUIRED') return expired;
      throw error;
    }
    if ([301, 401, 403].includes(data?.code)) return expired;
    if (data?.code !== 200) fail('NETWORK_REQUEST_FAILED');
    if (data.account === null && data.profile === null) return expired;
    const accountId = id(data.profile?.userId);
    const displayName = label(data.profile?.nickname, 512);
    if (!accountId || !displayName || accountId !== id(data.account?.id)) fail('NETWORK_REQUEST_FAILED');
    const avatarUrl = permittedUrl(data.profile.avatarUrl, artworkHosts);
    return { type: 'signedIn', account: { id: accountId, displayName, ...(avatarUrl ? { avatarUrl } : {}) } };
  }

  async function personalCollection(page, pageSize, host, path, map) {
    if (!host.account) fail('LOGIN_REQUIRED');
    const limit = Math.min(pageSize, 20);
    const data = await request(host, path, { limit, offset: (page - 1) * limit }, 96 * 1024, true);
    if ([301, 401, 403].includes(data?.code)) fail('LOGIN_REQUIRED');
    if (data?.code !== 200 || !Array.isArray(data.data) || typeof data.hasMore !== 'boolean') fail('NETWORK_REQUEST_FAILED');
    const items = data.data.slice(0, limit).map(map);
    if (items.some(item => !item)) fail('NETWORK_REQUEST_FAILED');
    return { items, page, pageSize, hasMore: data.hasMore };
  }

  const qualityRank = ['standard','high','lossless','hiResolution','immersive','master'];
  const qualityLevels = ['standard','exhigh','lossless','hires','sky','jymaster'];
  const actualLevels = {standard:'standard',higher:'high',exhigh:'high',lossless:'lossless',hires:'hiResolution',
    sky:'immersive',jyeffect:'immersive',dolby:'immersive',jymaster:'master'};
  const formats = ['flac','mp3','aac','m4a','wav','ogg'];
  const unavailable = () => ({type:'unavailable'});
  function qualityLimit(item, requested) {
    const rank = Math.max(0,qualityRank.indexOf(requested));
    return item?.neteaseMaxQuality === 'high' ? Math.min(rank,1) : rank;
  }
  const loginDenied = value => [301,401,403].includes(Number(value));
  function exactAudioRow(data, resource) {
    const rows = Array.isArray(data?.data) ? data.data : data?.data && typeof data.data === 'object' ? [data.data] : [];
    const matches = rows.filter(row => id(row?.id) === resource);
    if (matches.length > 1) fail('CONFLICT');
    return matches[0];
  }
  function previewMarker(row, item) {
    const flag = value => value === true || value === 1 || value === '1' || value === 'true';
    return item.availability === 'previewOnly' || row.freeTrialInfo != null || row.trialInfo != null ||
      flag(row.isPreview) || flag(row.is_preview) || flag(row.freeTrialPrivilege?.resConsumable) ||
      flag(row.freeTrialPrivilege?.userConsumable) || Number(row.freeTrialPrivilege?.listenType) > 0 ||
      (Number(row.time) > 0 && Number(row.time) + 2000 < item.durationMs);
  }
  function preview(row,url) {
    const durationMs = Math.round((Number(row.freeTrialInfo?.end) - Number(row.freeTrialInfo?.start)) * 1000);
    return {type:'preview',url,...(durationMs > 0 && durationMs <= 86400000 ? {durationMs} : {})};
  }
  function playable(row,url,maximum,download = false) {
    if (!url) return unavailable();
    const bitrate = Number.isInteger(row.br) && row.br > 0 && row.br <= 2147483647 ? row.br : undefined;
    const format = typeof row.type === 'string' ? row.type.trim().toLowerCase() : '';
    if (format && !formats.includes(format)) return unavailable();
    const losslessContainer = ['flac','wav'].includes(format);
    const level = typeof row.level === 'string' ? row.level.trim().toLowerCase() : '';
    let actualQuality = Object.prototype.hasOwnProperty.call(actualLevels,level) ? actualLevels[level] : undefined;
    // Do not infer Hi-Res from FLAC or label a contradictory lossy resource as lossless/Hi-Res.
    if (actualQuality && ['lossless','hiResolution','master'].includes(actualQuality) && format && !losslessContainer) actualQuality = undefined;
    if (!actualQuality) actualQuality = losslessContainer ? 'lossless' : bitrate >= 256000 ? 'high' : bitrate > 0 ? 'standard' : undefined;
    if (qualityRank.indexOf(actualQuality) > maximum || (download && (!actualQuality || !format))) return unavailable();
    const ttl = Number(row.expi);
    const expiresAtEpochMs = Number.isInteger(ttl) && ttl > 0 && ttl <= 86400 ? Date.now() + ttl * 1000 : undefined;
    return {type:'playable',url,...(actualQuality ? {actualQuality} : {}),...(format ? {format} : {}),
      ...(expiresAtEpochMs ? {expiresAtEpochMs} : {}),...(bitrate ? {bitrate} : {})};
  }
  function playbackRow(row,item,maximum,download = false) {
    if (loginDenied(row?.code)) return {type:'loginRequired'};
    if ([408,429,500,502,503,504].includes(Number(row?.code))) fail(Number(row.code) === 429 ? 'RATE_LIMITED' : 'NETWORK_REQUEST_FAILED');
    if (Number(row?.code) !== 200) return unavailable();
    const url = permittedUrl(row.url,mediaHosts);
    if (!url) return unavailable();
    if (previewMarker(row,item)) return download ? unavailable() : preview(row,url);
    return playable(row,url,maximum,download);
  }
  async function mediaRequest(host,path,params,signedIn,allowMissing = false) {
    try { return await request(host,path,params,48*1024,signedIn,allowMissing); }
    catch (error) {
      if (error?.code === 'LOGIN_REQUIRED') return {code:401};
      throw error;
    }
  }
  async function bitratePlayback(item,resource,maximum,host,signedIn) {
    const data = await mediaRequest(host,'/api/song/enhance/player/url',
      {ids:`[${resource}]`,br:maximum === 0 ? 128000 : 320000},signedIn);
    if (loginDenied(data?.code)) return {type:'loginRequired'};
    if (data?.code != null && Number(data.code) !== 200) return unavailable();
    return playbackRow(exactAudioRow(data,resource),item,maximum);
  }
  async function levelPlayback(item,resource,maximum,host) {
    let trial;
    const choices = [];
    for (let rank = maximum; rank >= 0; rank--) {
      choices.push([qualityLevels[rank],rank]);
      if (rank === 4) choices.push(['jyeffect',rank]);
    }
    for (const [level,rank] of choices) {
      const data = await mediaRequest(host,'/api/song/enhance/player/url/v1',
        {ids:`[${resource}]`,level,...(level === 'sky' ? {immerseType:'c51'} : {})},true,true);
      if (loginDenied(data?.code)) return {type:'loginRequired'};
      if (data === endpointMissing || [404,405,501].includes(Number(data?.code))) {
        // Endpoint absence is not an authorization denial. The compatibility request keeps the same account.
        const fallback = await bitratePlayback(item,resource,Math.min(maximum,1),host,true);
        return fallback.type === 'unavailable' ? trial ?? fallback : fallback;
      }
      if (Number(data?.code) !== 200 || !Array.isArray(data?.data)) fail('NETWORK_REQUEST_FAILED');
      const row = exactAudioRow(data,resource);
      if (!row) return unavailable();
      const result = playbackRow(row,item,Math.min(maximum,rank));
      if (result.type === 'loginRequired' || result.type === 'playable') return result;
      if (result.type === 'preview') trial ??= result;
    }
    return trial ?? unavailable();
  }

  const arrayOf = value => Array.isArray(value) ? value : [];
  const safeCount = value => Number.isSafeInteger(value) && value>=0 ? value : 0;
  async function social(host,path,params,privateOnly=false,maxResponseBytes) {
    if (privateOnly && !host.account) fail('LOGIN_REQUIRED');
    const data=await request(host,path,params,maxResponseBytes,Boolean(host.account));
    if ([301,401,403].includes(data.code)) fail('LOGIN_REQUIRED');
    if (data.code!==200) fail('NETWORK_REQUEST_FAILED');
    return data;
  }
  function comment(row) {
    const value=id(row?.commentId);
    if (!value) fail('PLUGIN_ERROR');
    const avatarUrl=permittedUrl(row.user?.avatarUrl,artworkHosts);
    return {id:value,user:label(row.user?.nickname,512)||'网易云用户',...(avatarUrl?{avatarUrl}:{}),
      content:label(row.content,4096)||'…',likedCount:safeCount(row.likedCount),timeText:label(row.timeStr,128),
      replyCount:safeCount(row.replyCount??arrayOf(row.beReplied).length)};
  }
  async function comments(song,offset,beforeTime,limit,host) {
    if (!id(song)||!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(beforeTime)||beforeTime<0) fail('INVALID_ARGUMENT');
    const data=await social(host,`/api/v1/resource/comments/R_SO_4_${song}`,{rid:song,offset,beforeTime,limit});
    if (!Array.isArray(data.comments)) fail('PLUGIN_ERROR');
    const comments=data.comments.map(comment),nextOffset=offset+comments.length;
    const totalCount=Math.max(safeCount(data.total),nextOffset);
    const cursor=nextOffset>=5000?safeCount(data.comments[comments.length-1]?.time):0;
    return {hotComments:offset===0?arrayOf(data.hotComments).map(comment):[],comments,totalCount,nextOffset,beforeTime:cursor,
      hasMore:comments.length>0 && (typeof data.more==='boolean'?data.more:nextOffset<totalCount) && (nextOffset<5000||cursor>0&&cursor!==beforeTime)};
  }
  async function replies(song,parent,time,limit,host) {
    if (!id(song)||!id(parent)||!Number.isSafeInteger(time)||time< -1) fail('INVALID_ARGUMENT');
    const {data}=await social(host,'/api/resource/comment/floor/get',{parentCommentId:parent,threadId:`R_SO_4_${song}`,time,limit});
    if (!Array.isArray(data?.comments)) fail('PLUGIN_ERROR');
    const replies=data.comments.map(comment);
    const nextTime=data.comments.reduce((t,row)=>safeCount(row.time)||t,time);
    return {replies,...(data.ownerComment?{owner:comment(data.ownerComment)}:{}),totalCount:Math.max(replies.length,safeCount(data.totalCount??data.total)),
      nextTime,hasMore:data.hasMore===true&&replies.length>0&&nextTime>0&&nextTime!==time};
  }
  async function wiki(song,host) {
    if (!id(song)) fail('INVALID_ARGUMENT');
    const root=await social(host,'/api/song/play/about/block/page',{songId:song});
    const blocks=root.data?.blocks??root.blocks;
    if (!Array.isArray(blocks)) fail('PLUGIN_ERROR');
    const titles={SONG_PLAY_ABOUT_MUSIC_MEMORY:'音乐记忆',SONG_PLAY_ABOUT_SIMILAR_SONG:'相似歌曲',SONG_PLAY_ABOUT_RELATED_PLAYLIST:'相关歌单',SONG_PLAY_ABOUT_SONG_BASIC:'歌曲信息'};
    const sections=[];
    for (const block of blocks) {
      if (!block) continue;
      const title=label(block.uiElement?.mainTitle?.title,512)||titles[block.code]||'歌曲百科';
      const lines=new Set();
      function add(value) { const text=label(value,4096); if(text) lines.add(text); }
      function collect(ui) {
        add(ui?.mainTitle?.title);
        for(const row of arrayOf(ui?.descriptions)) add(row?.description||row?.text);
        for(const row of arrayOf(ui?.subTitles)) add(row?.title);
        for(const row of arrayOf(ui?.buttons)) add(row?.text||row?.title);
      }
      for(const entry of arrayOf(block.creatives)) {
        collect(entry?.uiElement);
        for(const row of arrayOf(entry?.resources)) collect(row?.uiElement);
      }
      for(const row of arrayOf(block.resources)) {
        collect(row?.uiElement);
        const type=String(row?.resourceType).toUpperCase(), ext=row?.extensionInfo;
        const first=label(ext?.musicFirstListen?.date,100), count=safeCount(ext?.musicTotalPlay?.playCount);
        if(type==='FIRST_LISTEN'&&first) add(`第一次听：${first}`);
        if(type==='TOTAL_PLAY'&&count) add(`累计播放：${count} 次`);
      }
      if(lines.size) sections.push({title,lines:[...lines]});
    }
    return {sections};
  }
  async function recommendations(mode,seed,playlist,limit,host) {
    if (!Number.isInteger(limit)||limit<1||limit>100) fail('INVALID_ARGUMENT');
    let rows;
    if (mode==='daily') {
      const data=await social(host,'/api/v3/discovery/recommend/songs',{offset:0,total:true,limit},true);
      rows=data.data?.dailySongs??data.recommend;
    } else if (mode==='explore'||mode==='familiar') {
      const data=await social(host,'/api/v1/radio/get',{mode:mode.toUpperCase(),limit:Math.min(limit,50)},true);
      rows=data.data;
    } else if(mode==='heart'&&id(seed)&&id(playlist)) {
      const data=await social(host,'/api/playmode/intelligence/list',{songId:seed,type:'fromPlayOne',playlistId:playlist,startMusicId:seed,count:1},true);
      const ids=arrayOf(data.data).map(row=>id(row?.id)).filter(Boolean).slice(0,limit);
      if(!ids.length) fail('NOT_FOUND');
      const detail=await social(host,'/api/song/detail',{ids:`[${[...new Set(ids)].join(',')}]`},true);
      const indexed=new Map(arrayOf(detail.songs).map(row=>[id(row.id),row]));
      rows=ids.map(key=>indexed.get(key));
    } else fail('INVALID_ARGUMENT');
    if(!Array.isArray(rows)) fail('PLUGIN_ERROR');
    return {items:rows.slice(0,limit).map(track).filter(Boolean)};
  }
  const qrTitle='网易云音乐扫码登录',qrCookie='MUSIC_U',qrHeaders={Referer:'https://music.163.com/'};
  const qrUrl=/^https:\/\/music\.163\.com\/login\?codekey=[a-zA-Z0-9_-]+$/;
  async function qrStart(host) {
    const data=await qrRequest(host,origin+'/api/login/qrcode/unikey?type=1','type=1');
    const key=data.unikey??data.data?.unikey;
    return {key,url:origin+'/login?codekey='+key};
  }
  async function qrPoll(host,state) {
    const body='key='+encodeURIComponent(state.key)+'&type=1';
    const data=await qrRequest(host,origin+'/api/login/qrcode/client/login?'+body,body);
    if(data.rateLimited) return 'limited';
    return ({800:'expired',801:'waiting',802:'scanned',803:'confirmed'})[data.code]||'blocked';
  }
  // The challenge dies with the runtime. Only a user click can start or commit a login.
  async function qrState(host) {
    if (!host.auth?.pendingLogin) return null;
    const state=JSON.parse(await host.auth.pendingLogin() || 'null');
    return state && state.until>Date.now() && state.until<=Date.now()+300000 ? state : null;
  }
  async function qrPage(host) {
    const state=await qrState(host);
    const controls=[];
    const page={template:'connection',title:qrTitle,controls};
    if(!host.auth?.pendingLogin) {
      controls.push({type:'status',id:'upgrade',label:'扫码登录',value:'请更新宿主后再使用扫码登录'});
    } else if(!state) {
      controls.push({type:'button',id:'begin',label:host.account?'扫码添加另一个账号':'生成登录二维码'});
    } else {
      if(state.confirmed) controls.push({type:'button',id:'confirm',label:'保存并切换至已确认的插件账号'});
      else {
        controls.push({type:'qr',id:'scan',label:state.scanned?'请在手机上确认':'请使用官方客户端扫码',value:state.url});
        page.pollIntervalMs=3000;page.pollControl='poll';
      }
      controls.push({type:'button',id:'cancel',label:'取消本次登录'});
    }
    if(!state) controls.push({type:'nativeSignIn',id:'phone',value:'neteaseSms',label:'网易云音乐短信登录'});
    return page;
  }
  async function qrAction(control,host) {
    // Native sign-in and unknown controls do not belong to the plugin QR session.
    if (!['begin','poll','confirm','cancel'].includes(control)) fail('INVALID_ARGUMENT');
    const auth=host.auth;
    if(!auth?.pendingLogin || !auth.loginReady) fail('UNSUPPORTED_OPERATION');
    if(control==='cancel') {await auth.clearJar();return {refresh:true};}
    if(control==='begin') {
      await auth.clearJar();
      const data=await qrStart(host);
      if(typeof data.key!=='string'||!data.key||data.key.length>1024||typeof data.url!=='string'||data.url.length>512||!qrUrl.test(data.url)) fail('PLUGIN_ERROR');
      await auth.setPendingLogin(JSON.stringify({...data,until:Date.now()+180000}));
      return {refresh:true};
    }
    const state=await qrState(host);
    if(!state) {await auth.clearJar();return {message:'二维码已过期',refresh:true};}
    if(control==='confirm' && state.confirmed && await auth.loginReady()) {
      await auth.commitSession({displayName:qrTitle,jarFields:{token:qrCookie}});
      return {message:'已添加插件账号',refresh:true};
    }
    if(control!=='poll'||state.confirmed) fail('INVALID_ARGUMENT');
    let result;
    try {result=await qrPoll(host,state);} catch (_) {result='error';}
    if(result==='waiting') return {refresh:false};
    if(result==='scanned'||result==='confirmed' && await auth.loginReady()) {
      if(result==='scanned'&&state.scanned) return {refresh:false};
      await auth.setPendingLogin(JSON.stringify({...state,scanned:true,confirmed:result==='confirmed'}));
      return {refresh:true};
    }
    await auth.clearJar();
    return {message:({expired:'二维码已过期',blocked:'请在官方客户端完成验证',limited:'请求受限，请稍后再试'})[result]||'登录未确认，请重新扫码',refresh:true};
  }
  async function qrRequest(host,url,body) {
    const result=await host.http.request({url,jar:'login',headers:{Accept:'application/json',...qrHeaders,
      ...(body?{'Content-Type':'application/x-www-form-urlencoded'}:{})},...(body?{method:'POST',body}:{})});
    if(result.status===429) return {rateLimited:true};
    if(result.status!==200) fail('NETWORK_REQUEST_FAILED');
    return JSON.parse(result.body);
  }
  function supplementalInput(input,max) {
    if(!input||!Number.isSafeInteger(input.offset)||input.offset<0||input.offset>2147483647||
      !Number.isInteger(input.limit)||input.limit<1||input.limit>max) fail('INVALID_ARGUMENT');
    return input;
  }
  function count(raw,max=Number.MAX_SAFE_INTEGER) {
    const value=Number(raw);return Number.isSafeInteger(value)&&value>=0&&value<=max?value:0;
  }
  const requiredRows=rows=>{if(!Array.isArray(rows)) fail('PLUGIN_ERROR');return rows;};
  function supplementalPage(data,items,input,paginated=true) {
    const {offset,limit}=input;
    if(items.length>limit || new Set(items.map(row=>row.id)).size!==items.length) fail('PLUGIN_ERROR');
    const total=Math.max(items.length, data.count==null?offset+items.length:count(data.count,2147483647));
    const flag=data.hasMore??data.more;
    const hasMore=paginated&&(flag===true||flag===1||(flag==null&&offset+limit<total));
    if (hasMore&&items.length!==limit) fail('PLUGIN_ERROR');
    return {items,offset,limit,total,hasMore};
  }
  function cover(url) {const art=permittedUrl(url,artworkHosts);return art?{artworkUrl:art}:{};}
  function words(key,value,len=4096){const text=label(value,len);return text?{[key]:text}:{};}
  function presenter(row) {
    const key=id(row?.userId);return key?{id:key,title:label(row.nickname,1024)||'网易云主播',...cover(row.avatarUrl)}:undefined;
  }
  function podcast(row, subscribed) {
    const key=id(row?.id);if(!key) fail('PLUGIN_ERROR');
    const host=presenter(row.dj), categoryId=id(row.categoryId);
    return {id:key,title:label(row.name,1024)||'未知播客',...cover(row.picUrl),...words('description',row.desc),
      ...words('recommendation',row.rcmdText??row.rcmdtext),...words('category',row.category,1024),
      ...(categoryId?{categoryId}:{}),...(host?{host}:{}),episodeCount:count(row.programCount,2147483647),
      subscribers:count(row.subCount),playCount:count(row.playCount),subscribed:subscribed||row.subed===true};
  }
  function episode(row,parent) {
    const key=id(row?.id), linked=id(row?.radio?.id), podcastId=linked??parent;
    if(!key||!podcastId||(parent&&parent!==podcastId)) fail('PLUGIN_ERROR');
    const podcastTitle=label(row.radio?.name,1024)||'未知播客',title=label(row.name,1024)||'未知节目';
    const host=presenter(row.dj), image=cover(row.coverUrl??row.radio?.picUrl), main=track(row.mainSong);
    const durationMs=count(row.duration,86400000)||main?.durationMs||0;
    const playback=main?{...main,title,artists:[{name:host?.title??podcastTitle}],album:{name:podcastTitle},...image,
      ...(durationMs?{durationMs}:{})}:undefined;
    return {id:key,title,podcastId,podcastTitle,...image,...words('description',row.description),...(host?{host}:{}),
      ...(playback?{track:playback}:{}),durationMs,createdAt:count(row.createTime),listenerCount:count(row.listenerCount),
      likedCount:count(row.likedCount),commentCount:count(row.commentCount)};
  }

  // Optional native-equivalent projection of the same one-shot public toplist response.
  // The standard rankings page below remains independent of this opt-in metadata.
  function rankingSnapshotV1(data, page, size, reply) {
    const owns = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
    if (page !== 1 || size !== 100 || data.list.length > size ||
        (owns(data, 'total') && data.total !== data.list.length) ||
        ['more', 'hasMore'].some(key => owns(data, key) && data[key] !== false)) return null;

    const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    const blank = value => /^[\u0009-\u000d\u001c-\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/u.test(value);
    const bounded = (value, max) => typeof value === 'string' && [...value].length <= max;
    const text = value => value == null ? '' : value;
    const id = raw => {
      if (typeof raw !== 'string' && (!Number.isSafeInteger(raw) || raw <= 0)) return null;
      const value = String(raw);
      return /^[1-9][0-9]{0,18}$/.test(value) && (value.length < 19 || value <= '9223372036854775807')
        ? value : null;
    };
    const integer = (raw, maximum, missing) => {
      if (raw == null) return missing;
      const value = typeof raw === 'string' && /^-?(?:0|[1-9][0-9]*)$/.test(raw) ? Number(raw) : raw;
      return Number.isSafeInteger(value) && value >= -maximum - 1 && value <= maximum ? value : null;
    };
    const items = [];
    for (const row of data.list) {
      if (!object(row) || !object(row.creator)) return null;
      const key = id(row.id), creatorId = id(row.creator.userId);
      if (!key || !creatorId) return null;
      const name = text(row.name), creatorName = text(row.creator.nickname);
      const descriptions = [text(row.description), text(row.copywriter)];
      const covers = [text(row.coverImgUrl), text(row.picUrl), text(row.coverUrl)];
      if (![name, creatorName, ...descriptions, ...covers].every(value => bounded(value, 4096)) ||
          (creatorName !== '' && blank(creatorName))) return null;

      const title = blank(name) ? '未命名歌单' : name;
      const desc = descriptions.find(value => !blank(value));
      const cover = covers.find(value => !blank(value));
      const artworkUrl = cover?.replace(/^http:\/\//i, 'https://');
      if (artworkUrl && (permittedUrl(artworkUrl, artworkHosts) !== artworkUrl ||
          /(?:[^\x21-\x7e]|[<>"{}|\x5e\x60\x5b\x5d]|%(?![0-9a-fA-F]{2}))/u.test(artworkUrl))) return null;
      const trackCount = integer(row.trackCount, 2147483647, 0);
      const playCount = integer(row.playCount, Number.MAX_SAFE_INTEGER, 0);
      const collectionType = integer(row.specialType, 2147483647, -1);
      if (trackCount === null || playCount === null || collectionType === null ||
          (owns(row, 'subscribed') && typeof row.subscribed !== 'boolean')) return null;

      const common = {id:key, title, ...(artworkUrl ? {artworkUrl} : {})};
      const subtitle = label(row.updateFrequency, 1024);
      items.push({
        ranking: {...common, ...(subtitle ? {subtitle} : {})},
        playlist: {...common, creatorId, ...(creatorName ? {creatorName} : {}),
          trackCount: Math.max(0, trackCount), playCount: Math.max(0, playCount),
          ...(desc ? {description:desc} : {}), ...(collectionType >= 0 ? {collectionType} : {}),
          ...(owns(row, 'subscribed') ? {isSubscribed:row.subscribed} : {})},
      });
    }
    const snapshot = {version:1, complete:true, total:items.length, items};
    let bytes = 0;
    for (const character of JSON.stringify({...reply, rankingSnapshot:snapshot})) {
      const n = character.codePointAt(0);
      bytes += n < 0x80 ? 1 : n < 0x800 ? 2 : n < 0x10000 ? 3 : 4;
      if (bytes > 128 * 1024) return null;
    }
    return snapshot;
  }

  globalThis.meloxPlugin = {
    async recognitionOrder(rows) {
      if(!Array.isArray(rows)||!rows.length||rows.length>32) fail('INVALID_ARGUMENT');
      const sane=row=>row.durationMs<=0||row.startTimeMs<row.durationMs;
      return {keys:rows.slice().sort((a,b)=>Number(sane(b))-Number(sane(a)) || a.resultOrder-b.resultOrder).map(row=>row.key)};
    },
    async uiPage(req,host) {if(req.entry!=='login') fail('INVALID_ARGUMENT');return qrPage(host);},
    async uiAction(req,host) {if(req.entry!=='login') fail('INVALID_ARGUMENT');return qrAction(req.control,host);},
    trackComments:comments,commentReplies:replies,trackWiki:wiki,recommendations,
    async resolveDownload(item, quality, host) {
      if (item?.availability === 'previewOnly' || item?.availability === 'unavailable') return unavailable();
      const resource = id(item?.id);
      if (!resource) return unavailable();
      const maximum = qualityLimit(item,quality);
      const level = qualityLevels[maximum];
      const data = await mediaRequest(host,'/api/song/enhance/download/url/v1',
        {id:resource,level,...(level === 'sky' ? {immerseType:'c51'} : {})},Boolean(host.account));
      if (loginDenied(data?.code)) return {type:'loginRequired'};
      if (Number(data?.code) !== 200) return unavailable();
      return playbackRow(exactAudioRow(data,resource),item,maximum,true);
    },
    authenticationStatus,
    async accountSummary(host) {
      const status = await authenticationStatus(host);
      if (status.type === 'expired') fail('LOGIN_REQUIRED');
      return status.account ?? null;
    },
    async cloudTracks(input,host) {
      const {offset,limit}=supplementalInput(input,200);
      if (!host.account) fail('LOGIN_REQUIRED');
      const data=await social(host,'/api/v1/cloud/get',{offset,limit},true,96*1024);
      const items=requiredRows(data.data).map(row=>{
        const song=track(row.simpleSong),key=id(row.songId)??song?.id;
        if(!key||!song) fail('PLUGIN_ERROR');
        return {id:key,track:song,fileSize:count(row.fileSize),bitrate:count(row.bitrate,2147483647),addedAt:count(row.addTime)};
      });
      return {...supplementalPage(data,items,input),usedBytes:count(data.size),maxBytes:count(data.maxSize)};
    },
    async podcastCategories(input,host) {
      const {limit}=supplementalInput(input,100);
      const data=await social(host,'/api/djradio/category/get',{},Boolean(host.account));
      const rows=requiredRows(data.categories);
      if(rows.length>limit) fail('PLUGIN_ERROR');
      return supplementalPage(data,rows.map(row=>{
        const key=id(row.id);if(!key) fail('PLUGIN_ERROR');
        return {id:key,title:label(row.name,1024)||'播客',...cover(row.pic96x96Url??row.pic56x56Url)};
      }),input,false);
    },
    async podcasts(input,host) {
      const {offset,limit,mode}=supplementalInput(input,100);
      const validId=id(input.id);
      const signedIn=Boolean(host.account);
      let data, rows;
      switch(mode) {
        case 'featured': data=await social(host,'/api/djradio/recommend/v1',{},signedIn);rows=requiredRows(data.djRadios);break;
        case 'personalized': data=await social(host,'/api/djradio/personalize/rcmd',{limit},signedIn);rows=requiredRows(data.data);break;
        case 'category': if (!validId) fail('INVALID_ARGUMENT');
          data=await social(host,'/api/djradio/hot',{cateId:validId,offset,limit},signedIn);rows=requiredRows(data.djRadios);break;
        case 'detail': if (!validId) fail('INVALID_ARGUMENT');
          data=await social(host,'/api/djradio/v2/get',{id:validId},signedIn);rows=[data.data??data.djRadio];break;
        case 'subscriptions': if(!signedIn) fail('LOGIN_REQUIRED');
          data=await social(host,'/api/djradio/get/subed',{offset,limit,total:true},true);rows=requiredRows(data.djRadios);break;
        default: fail('INVALID_ARGUMENT');
      }
      const items=rows.slice(0,limit).map(row=>podcast(row,mode==='subscriptions'));
      if (mode==='detail' && items[0]?.id!==validId) fail('PLUGIN_ERROR');
      return supplementalPage(data,items,input,mode==='category'||mode==='subscriptions');
    },
    async podcastEpisodes(input,host) {
      const {offset,limit,mode}=supplementalInput(input,100);
      const target=id(input.id);
      if (!target || !['episode','episodes'].includes(mode)) fail('INVALID_ARGUMENT');
      const single=mode==='episode';
      const data=await social(host,single?'/api/dj/program/detail':'/api/dj/program/byradio',
        single?{id:target}:{radioId:target,offset,limit,asc:input.ascending===true},Boolean(host.account),96*1024);
      const rows=single?[data.program??data.data]:requiredRows(data.programs);
      const items=rows.map(row=>episode(row,single?null:target));
      if (single&&items[0]?.id!==target) fail('PLUGIN_ERROR');
      return supplementalPage(data,items,input,!single);
    },
    async privateMessageRead(input) {
      const {action, limit, peer} = input;
      const max = {contacts:1000, conversations:100, history:200};
      if (!Object.prototype.hasOwnProperty.call(max,action) || !Number.isInteger(limit) || limit < 1 || limit > max[action]) fail('INVALID_ARGUMENT');
      let payload;
      if (action === 'history') {
        if (typeof peer !== 'string' || !/^[1-9][0-9]{0,18}$/.test(peer)) fail('INVALID_ARGUMENT');
        payload = {userId:peer,limit,time:-1,total:'true'};
      } else {
        if (peer !== undefined) fail('INVALID_ARGUMENT');
        payload = action === 'contacts' ? {offset:0,limit,order:true} : {offset:0,limit,total:'true'};
      }
      return {operation:action,payload:JSON.stringify(payload)};
    },
    async libraryMutation(input) {
      const ref = v => {
        if (typeof v !== 'string' || !/^[1-9][0-9]{0,18}$/.test(v)) fail('INVALID_ARGUMENT');
        return v;
      };
      const flag = () => { if (typeof input.value !== 'boolean') fail('INVALID_ARGUMENT'); return input.value; };
      const plan = (operation, fields) => ({operation, payload:JSON.stringify(fields)});
      switch(input.action) {
        case 'radioTrash': return plan(input.action,{alg:'RT',songId:ref(input.song),time:25});
        case 'recommendationDislike': return plan(input.action,{resId:ref(input.song),resType:4,sceneType:1});
        case 'directShare': case 'timelineShare': {
          const direct=input.action==='directShare';
          if(!(direct?['song','playlist','album']:['song','playlist']).includes(input.kind)) fail('INVALID_ARGUMENT');
          return plan(input.action,{id:ref(input.resource),type:input.kind,...(direct?{userIds:`[${ref(input.user)}]`}:{})});
        }
        case 'message': return plan('privateText',{type:'text',userIds:`[${ref(input.user)}]`});
        case 'roomCreate': return plan(input.action,{refer:'songplay_more'});
        case 'roomQueue': case 'roomCommand': case 'roomEnd': case 'roomJoin': {
          if(typeof input.room!=='string'||!input.room.trim()||input.room.length>256||/[\x00-\x1f]/.test(input.room)) fail('INVALID_ARGUMENT');
          return plan(input.action,input.action==='roomJoin'?{refer:'inbox_invite',roomId:input.room,inviterId:ref(input.user)}:{roomId:input.room});
        }
        case 'cloudPublish': return plan(input.action,{songid:ref(input.song)});
        case 'cloudDelete': return plan(input.action,{songIds:`[${ref(input.song)}]`});
        case 'podcastSubscribe': case 'podcastUnsubscribe': return plan(input.action,{id:ref(input.playlist)});
        case 'favorite': return plan('songLike', {trackId:ref(input.song), like:flag()});
        case 'member': return plan('playlistTracks', {op:flag()?'add':'del', pid:ref(input.playlist),
          trackIds:`[${ref(input.song)}]`, imme:'true'});
        case 'create': {
          if (typeof input.name !== 'string' || !input.name.trim()) fail('INVALID_ARGUMENT');
          return plan('playlistCreate', {name:input.name, privacy:flag()?10:0});
        }
        case 'subscribe': return flag()?plan('playlistSubscribe',{id:ref(input.playlist),t:1}):
          plan('playlistUnsubscribe',{id:ref(input.playlist)});
        case 'delete': return plan('playlistDelete',{pid:ref(input.playlist)});
        default: fail('INVALID_ARGUMENT');
      }
    },
    async favoriteTrackIds(host) {
      const status=await authenticationStatus(host);
      if(status.type!=='signedIn') fail('LOGIN_REQUIRED');
      const ids=new Set(), cursors=new Set();
      let checkPoint;
      for(let page=0;page<15;page++) {
        const data=await social(host,'/api/song/like/get',{uid:status.account.id,...(checkPoint?{checkPoint}:{})},true);
        if(!Array.isArray(data.ids)) fail('NETWORK_REQUEST_FAILED');
        for(const value of data.ids) {
          const key=id(value);if(!key)fail('PLUGIN_ERROR');ids.add(key);
        }
        if(ids.size>10000) fail('PLUGIN_ERROR');
        if(data.hasMore===undefined||data.hasMore===false||data.hasMore===0||data.hasMore==='0') return {ids:[...ids]};
        if(![true,1,'1'].includes(data.hasMore)) fail('PLUGIN_ERROR');
        checkPoint=String(data.checkPoint??'').trim();
        if(!checkPoint||checkPoint.length>512||cursors.has(checkPoint)) fail('PLUGIN_ERROR');
        cursors.add(checkPoint);
      }
      fail('PLUGIN_ERROR');
    },
    async recentTracks(limit,host) {
      if(!Number.isInteger(limit)||limit<1||limit>100) fail('INVALID_ARGUMENT');
      const root=await social(host,'/api/play-record/song/list',{limit},true);
      if(!Array.isArray(root.data?.list)) fail('PLUGIN_ERROR');
      const items=root.data.list.slice(0,limit).map(entry=>track(entry?.data));
      if(items.some(item=>!item)) fail('PLUGIN_ERROR');
      return {items};
    },
    async userPlaylists(page, pageSize, host) {
      const status = await authenticationStatus(host);
      if (status.type !== 'signedIn') fail('LOGIN_REQUIRED');
      const limit = Math.min(pageSize, 20);
      const offset = (page - 1) * limit;
      const data = await request(host, '/api/user/playlist', { uid: status.account.id, limit, offset, includeVideo: true }, 96 * 1024, true);
      if ([301, 401, 403].includes(data?.code)) fail('LOGIN_REQUIRED');
      if (data?.code !== 200 || !Array.isArray(data.playlist) || typeof data.more !== 'boolean') fail('NETWORK_REQUEST_FAILED');
      const items = data.playlist.slice(0, limit).map(playlistSummary);
      if (items.some(item => !item)) fail('NETWORK_REQUEST_FAILED');
      return { items, page, pageSize, hasMore: data.more };
    },
    savedAlbums(page, pageSize, host) {
      return personalCollection(page, pageSize, host, '/api/album/sublist', albumSummary);
    },
    followedArtists(page, pageSize, host) {
      return personalCollection(page, pageSize, host, '/api/artist/sublist', artistSummary);
    },
    async search(query, page, pageSize, host) {
      if (!query.trim()) return { items: [], page, pageSize, total: 0, hasMore: false };
      const limit = Math.min(pageSize, 20);
      const offset = (page - 1) * limit;
      const data = await request(host, '/api/cloudsearch/pc', { s: query.trim(), type: 1, limit, offset });
      if (data?.code !== 200) fail('NETWORK_REQUEST_FAILED');
      const songs = data.result?.songs;
      if (!Array.isArray(songs) && !(songs == null && data.result?.songCount === 0)) fail('NETWORK_REQUEST_FAILED');
      const rows = (songs ?? []).slice(0, limit);
      const total = data.result?.songCount;
      const totalKnown = Number.isSafeInteger(total) && total >= 0;
      return { items: rows.map(track).filter(Boolean), page, pageSize,
        ...(totalKnown ? { total } : {}), hasMore: rows.length > 0 && (totalKnown ? offset + rows.length < total : rows.length === limit) };
    },
    playlists(page, pageSize, host) {
      return playlistPage(host, null, page, pageSize);
    },
    searchPlaylists(query, page, pageSize, host) {
      const keyword = query.trim();
      return keyword ? playlistPage(host, keyword, page, pageSize) : emptyPage(page, pageSize);
    },
    playlistDetail(value, page, pageSize, host) {
      return playlistDetail(value, page, pageSize, host, Boolean(host.account));
    },
    async rankings(page, pageSize, host) {
      const data = await request(host, '/api/toplist', {}, 96 * 1024);
      if (data?.code !== 200 || !Array.isArray(data.list)) fail('NETWORK_REQUEST_FAILED');
      const charts = data.list.flatMap(row => {
        const summary = playlistSummary(row);
        if (!summary) return [];
        const subtitle = label(row.updateFrequency, 1024);
        const { id, title, artworkUrl } = summary;
        return [{ id, title, ...(artworkUrl ? { artworkUrl } : {}), ...(subtitle ? { subtitle } : {}) }];
      });
      const offset = (page - 1) * pageSize;
      const ordinary = { items: charts.slice(offset, offset + pageSize), page, pageSize, total: charts.length,
        hasMore: offset + pageSize < charts.length };
      const snapshot = rankingSnapshotV1(data, page, pageSize, ordinary);
      return snapshot ? { ...ordinary, rankingSnapshot:snapshot } : ordinary;
    },
    async rankingTracks(value, page, pageSize, host) {
      return (await playlistDetail(value, page, pageSize, host)).tracks;
    },
    async homeFeed(playlistLimit, newSongLimit, rankingLimit, host) {
      const [playlists, songs, charts] = await Promise.allSettled([
        playlistLimit > 0 ? request(host, '/api/personalized/playlist', { limit: playlistLimit }) : null,
        newSongLimit > 0 ? request(host, '/api/personalized/newsong', { limit: newSongLimit }, 96 * 1024) : null,
        rankingLimit > 0 ? globalThis.meloxPlugin.rankings(1, rankingLimit, host) : null,
      ]);
      const successful = result => result.status === 'fulfilled' ? result.value : null;
      const entries = result => {
        const data = successful(result);
        return data?.code === 200 && Array.isArray(data.result) ? data.result : [];
      };
      const recommendedPlaylists = entries(playlists).map(playlistSummary).filter(Boolean).slice(0, playlistLimit);
      const newSongs = entries(songs).map(row => track(row?.song)).filter(Boolean).slice(0, newSongLimit);
      const rankings = successful(charts)?.items ?? [];
      if (playlistLimit + newSongLimit + rankingLimit > 0 && !recommendedPlaylists.length && !newSongs.length && !rankings.length) {
        const error = [playlists, songs, charts].find(result => result.status === 'rejected');
        if (error) throw error.reason;
      }
      return { recommendedPlaylists, newSongs, rankings };
    },
    searchAlbums(query, page, pageSize, host) {
      return searchCollections(query, page, pageSize, host, 10, 'albums', 'albumCount', albumSummary);
    },
    searchArtists(query, page, pageSize, host) {
      return searchCollections(query, page, pageSize, host, 100, 'artists', 'artistCount', artistSummary);
    },
    async albumDetail(value, page, pageSize, host) {
      const resource = id(value);
      if (!resource) fail('INVALID_ARGUMENT');
      const data = await request(host, `/api/v1/album/${resource}`, {}, 96 * 1024);
      const summary = albumSummary(data?.album);
      if (data?.code !== 200 || summary?.id !== resource || !Array.isArray(data.songs)) fail('NOT_FOUND');
      const offset = (page - 1) * pageSize;
      return { summary, tracks: { items: data.songs.slice(offset, offset + pageSize).map(track).filter(Boolean),
        page, pageSize, total: data.songs.length, hasMore: offset + pageSize < data.songs.length } };
    },
    async artistDetail(value, page, pageSize, host) {
      const resource = id(value);
      if (!resource) fail('INVALID_ARGUMENT');
      const limit = Math.min(pageSize, 10);
      const offset = (page - 1) * limit;
      const profile = await request(host, '/api/artist/head/info/get', { id: resource });
      const summary = artistSummary(profile?.data?.artist);
      if (profile?.code !== 200 || summary?.id !== resource) fail('NOT_FOUND');
      const data = await request(host, '/api/v1/artist/songs', { id: resource, limit, offset, order: 'hot' });
      if (data?.code !== 200 || !Array.isArray(data.songs)) fail('NETWORK_REQUEST_FAILED');
      const rows = data.songs.slice(0, limit);
      const total = data.total;
      const known = Number.isSafeInteger(total) && total >= 0;
      return { summary, tracks: { items: rows.map(track).filter(Boolean), page, pageSize,
        ...(known ? { total } : {}), hasMore: rows.length > 0 && (typeof data.more === 'boolean' ? data.more
          : known ? offset + rows.length < total : rows.length === limit) } };
    },
    async lyrics(item, host) {
      const resource = id(item.id);
      if (!resource) return { lines: [] };
      try {
        const rich = await request(host, '/api/song/lyric/v1', { id: resource, lv: -1, tv: -1, rv: -1, yv: -1, ytv: -1, yrv: -1 });
        if (rich?.code === 200) {
          const result = lyricResult(rich);
          if (result.lines.length) return result;
        }
      } catch (error) {
        if (error?.code === 'RATE_LIMITED') throw error;
      }
      return lyricResult(await request(host, '/api/song/lyric', { id: resource, lv: -1, tv: -1, rv: -1 }));
    },
    async resolvePlayback(item, quality, host) {
      const resource = id(item?.id);
      if (!resource || item.availability === 'unavailable') return unavailable();
      const maximum = qualityLimit(item,quality);
      return host.account && maximum >= 2 && item.availability !== 'previewOnly'
        ? levelPlayback(item,resource,maximum,host)
        : bitratePlayback(item,resource,Math.min(maximum,1),host,Boolean(host.account));
    },
  };
})();
