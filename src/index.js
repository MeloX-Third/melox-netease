/* SPDX-License-Identifier: GPL-3.0-only */
(() => {
  const origin = 'https://music.163.com';
  const headers = { Referer: `${origin}/`, 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' };
  const mediaHosts = new Set(['m7.music.126.net', 'm8.music.126.net', 'm10.music.126.net']);
  const artworkHosts = new Set(['p1.music.126.net', 'p2.music.126.net']);
  const fail = code => { throw { code }; };

  function id(value) {
    const candidate = typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : '';
    return /^[1-9][0-9]{0,19}$/.test(candidate) ? candidate : null;
  }

  function permittedUrl(value, hosts) {
    if (typeof value !== 'string' || value.length > 4096) return;
    const match = /^https?:\/\/([a-z0-9.-]+)(\/[^\s\\#]+)$/i.exec(value);
    if (match && hosts.has(match[1].toLowerCase())) return `https://${match[1].toLowerCase()}${match[2]}`;
  }

  async function request(host, path, params, maxResponseBytes, authenticated = false) {
    const query = Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
    const response = await host.http.request({ url: `${origin}${path}${query ? `?${query}` : ""}`, headers,
      ...(maxResponseBytes ? { maxResponseBytes } : {}), ...(authenticated ? { credential: "active" } : {}) });
    if (response.status === 429) fail('RATE_LIMITED');
    if (response.status === 401 || response.status === 403) fail('LOGIN_REQUIRED');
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
    const artworkUrl = permittedUrl(row.coverImgUrl ?? row.picUrl, artworkHosts);
    return { id: resource, title, ...(artworkUrl ? { artworkUrl } : {}),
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

  globalThis.meloxPlugin = {
    authenticationStatus,
    async accountSummary(host) {
      const status = await authenticationStatus(host);
      if (status.type === 'expired') fail('LOGIN_REQUIRED');
      return status.account ?? null;
    },
    async userPlaylists(page, pageSize, host) {
      const status = await authenticationStatus(host);
      if (status.type !== 'signedIn') fail('LOGIN_REQUIRED');
      const limit = Math.min(pageSize, 20);
      const offset = (page - 1) * limit;
      const data = await request(host, '/api/user/playlist', { uid: status.account.id, limit, offset }, 96 * 1024, true);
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
      const data = await request(host, '/api/search/get/web', { s: query.trim(), type: 1, limit, offset });
      if (data?.code !== 200) fail('NETWORK_REQUEST_FAILED');
      const rows = Array.isArray(data.result?.songs) ? data.result.songs.slice(0, limit) : [];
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
      return { items: charts.slice(offset, offset + pageSize), page, pageSize, total: charts.length,
        hasMore: offset + pageSize < charts.length };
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
      const resource = id(item.id);
      if (!resource || item.availability === 'unavailable') return { type: 'unavailable' };
      const data = await request(host, '/api/song/enhance/player/url', { ids: `[${resource}]`, br: quality === 'standard' ? 128000 : 320000 });
      const row = Array.isArray(data?.data) ? data.data.find(entry => id(entry?.id) === resource) : null;
      const url = row?.code === 200 ? permittedUrl(row.url, mediaHosts) : undefined;
      if (!url) return { type: 'unavailable' };
      if (row.freeTrialInfo != null || item.availability === 'previewOnly') {
        const duration = Math.round((Number(row.freeTrialInfo?.end) - Number(row.freeTrialInfo?.start)) * 1000);
        return { type: 'preview', url, ...(duration > 0 && duration <= 86400000 ? { durationMs: duration } : {}) };
      }
      const bitrate = row.br;
      return { type: 'playable', url,
        ...(Number.isInteger(bitrate) && bitrate > 0 && bitrate <= 2147483647 ? { bitrate, actualQuality: bitrate >= 256000 ? 'high' : 'standard' } : {}) };
    },
  };
})();
