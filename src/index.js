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

  async function request(host, path, params) {
    const query = Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
    const response = await host.http.request({ url: `${origin}${path}?${query}`, headers });
    if (response.status === 429) fail('RATE_LIMITED');
    if (response.status === 401 || response.status === 403) fail('LOGIN_REQUIRED');
    if (response.status < 200 || response.status >= 300) fail('NETWORK_REQUEST_FAILED');
    try { return JSON.parse(response.body); } catch (_) { fail('NETWORK_REQUEST_FAILED'); }
  }

  const label = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
  function track(row) {
    const resource = id(row?.id);
    const title = label(row?.name, 1024);
    if (!resource || !title) return null;
    const artists = (row.ar ?? row.artists ?? []).slice(0, 32)
      .map(artist => ({ name: label(artist?.name, 512) })).filter(artist => artist.name);
    const album = row.al ?? row.album;
    const albumName = label(album?.name, 1024);
    const artworkUrl = permittedUrl(album?.picUrl ?? album?.blurPicUrl, artworkHosts);
    const durationMs = row.dt ?? row.duration;
    return { id: resource, title, artists: artists.length ? artists : [{ name: '未知歌手' }],
      ...(albumName ? { album: { name: albumName } } : {}), ...(artworkUrl ? { artworkUrl } : {}),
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

  globalThis.meloxPlugin = {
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
    async lyrics(item, host) {
      const resource = id(item.id);
      if (!resource) return { lines: [] };
      const data = await request(host, '/api/song/lyric', { id: resource, lv: -1, tv: -1, rv: -1 });
      const translation = new Map(lrc(data?.tlyric?.lyric).map(row => [row.timeMs, row.text]));
      const romanization = new Map(lrc(data?.romalrc?.lyric).map(row => [row.timeMs, row.text]));
      return { lines: lrc(data?.lrc?.lyric).map(row => ({ ...row,
        ...(translation.has(row.timeMs) ? { translation: translation.get(row.timeMs) } : {}),
        ...(romanization.has(row.timeMs) ? { romanization: romanization.get(row.timeMs) } : {}),
      })) };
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
