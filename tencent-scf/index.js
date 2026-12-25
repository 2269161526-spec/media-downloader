// 一键解析 · 小红书国内小助手 (Tencent Cloud SCF Web 函数, Node.js 18+)
// POST /api/parse  {url, platform:"xiaohongshu"} -> {authorName, authorHandle, authorAvatar, text, postId, media:[...]}
// GET  /api/media?u=<encoded media url>&name=<filename> -> proxied file with CORS + Content-Disposition
// Only public pages are used. No cookies from the user, no login bypass.
// Runs as a plain HTTP server on 0.0.0.0:9000 (SCF Web function contract).
'use strict';
const http = require('node:http');

const UA_MOBILE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const UA_ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const UA_DESKTOP =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Only the downloader page may call this from a browser. Origin can be
// spoofed by non-browser clients, so this is a speed bump, not real auth;
// the real cost guardrails are SCF max-concurrency + budget alert (README).
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'https://2269161526-spec.github.io';

function corsHeaders(req) {
  const origin = req.headers.origin || '';
  return {
    'Access-Control-Allow-Origin': origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Disposition, Content-Type',
    Vary: 'Origin',
  };
}
function sendJson(req, res, data, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(req) });
  res.end(body);
}
function fail(req, res, message, status = 422) {
  sendJson(req, res, { error: message }, status);
}

// Lightweight per-IP rate sanity (in-memory; resets on cold start).
const hits = new Map();
function rateLimited(req, kind) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const limit = kind === 'parse' ? 30 : 180; // per minute
  const key = `${kind}:${ip}`;
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > limit;
}

function decodeHtml(s) {
  if (!s) return '';
  return String(s)
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

async function fetchText(url, opts = {}) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      'User-Agent': opts.ua || UA_MOBILE,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      ...(opts.referer ? { Referer: opts.referer } : {}),
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  return { res, text, finalUrl: res.url || url };
}

function proxyMedia(origin, rawUrl, filename) {
  if (!rawUrl) return rawUrl;
  let u = rawUrl.startsWith('//') ? 'https:' + rawUrl : rawUrl;
  if (u.startsWith('http://')) u = 'https://' + u.slice(7);
  const q = new URLSearchParams({ u });
  if (filename) q.set('name', filename);
  return `${origin}/api/media?${q.toString()}`;
}
function imgItem(origin, url, extra = {}) {
  const clean = url.startsWith('//') ? 'https:' + url : url;
  return {
    type: 'image',
    url: proxyMedia(origin, clean),
    thumbnail: proxyMedia(origin, extra.thumbnail || clean),
    width: extra.width || 0,
    height: extra.height || 0,
    ext: extra.ext || 'jpg',
  };
}
function videoItem(origin, url, extra = {}) {
  const clean = url.startsWith('//') ? 'https:' + url : url;
  const variants = (extra.variants && extra.variants.length
    ? extra.variants
    : [{ url: clean, label: extra.label || '默认画质', width: extra.width || 0, height: extra.height || 0 }]
  ).map((v) => ({
    url: proxyMedia(origin, v.url.startsWith('//') ? 'https:' + v.url : v.url),
    bitrate: v.bitrate || 0,
    width: v.width || 0,
    height: v.height || 0,
    label: v.label || '默认画质',
  }));
  return {
    type: 'video',
    url: variants[0].url,
    thumbnail: extra.thumbnail ? proxyMedia(origin, extra.thumbnail) : '',
    variants,
    width: extra.width || variants[0].width || 0,
    height: extra.height || variants[0].height || 0,
    ext: 'mp4',
  };
}

/* ---------------- Xiaohongshu (ported from Cloudflare worker.js) ---------------- */
function extractInitialState(html) {
  const marker = 'window.__INITIAL_STATE__=';
  const i = html.indexOf(marker);
  if (i < 0) return null;
  let s = html.slice(i + marker.length);
  const end = s.indexOf('</script>');
  if (end > 0) s = s.slice(0, end);
  s = s.trim().replace(/;$/, '');
  s = s.replace(/([:,\[])undefined(?=[,}\]])/g, '$1null');
  try { return JSON.parse(s); } catch (e) { return null; }
}

function xhsNoteFromState(state, targetId) {
  if (!state) return null;
  const direct = state.noteData?.data?.noteData;
  if (direct && (!targetId || direct.noteId === targetId || direct.imageList || direct.video)) return direct;
  const map = state.note?.noteDetailMap || {};
  for (const k of Object.keys(map)) {
    const n = map[k]?.note;
    if (n && (!targetId || k === targetId || n.noteId === targetId)) return n;
  }
  const seen = new Set();
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 7 || seen.has(o)) return null;
    seen.add(o);
    if (o.noteId && (!targetId || o.noteId === targetId) && (o.imageList || o.video)) return o;
    for (const k of Object.keys(o)) {
      const hit = walk(o[k], depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  return walk(state, 0);
}

// Scoped raw-HTML fallback; never falls back to og:image (video cover).
function xhsNoteFromRawHtml(html, targetId) {
  if (!html || !targetId) return null;
  const at = html.indexOf(`"noteId":"${targetId}"`);
  if (at < 0) return null;
  const seg = html.slice(Math.max(0, at - 20000), at + 200000);
  const clean = (u) => decodeHtml(u).replace(/\\u002F/gi, '/');
  const masterUrls = [...seg.matchAll(/"masterUrl":"([^"]+)"/g)].map((m) => clean(m[1]));
  const imageUrls = [];
  const seenFile = new Set();
  for (const m of seg.matchAll(/"urlDefault":"([^"]+)"/g)) {
    const u = clean(m[1]);
    const key = u.split('!')[0].split('?')[0];
    if (!seenFile.has(key)) { seenFile.add(key); imageUrls.push(u); }
  }
  if (!masterUrls.length && !imageUrls.length) return null;
  const title = (seg.match(/"title":"([^"]*)"/) || [])[1] || '';
  const nick = (seg.match(/"nickName":"([^"]*)"/) || [])[1] || '';
  return {
    noteId: targetId,
    title: decodeHtml(title),
    desc: '',
    type: masterUrls.length ? 'video' : 'normal',
    user: { nickName: decodeHtml(nick), userId: 'xiaohongshu', avatar: '' },
    imageList: imageUrls.map((u) => ({ urlDefault: u })),
    video: masterUrls.length
      ? { media: { stream: { h264: masterUrls.map((u) => ({ masterUrl: u })) } } }
      : null,
  };
}

async function xhsAttempt(url, ua, extraHeaders) {
  try {
    const { text } = await fetchText(url, { ua, headers: extraHeaders || {} });
    return text || '';
  } catch (e) { return ''; }
}

// Follow the short link manually so the site-set acw_tc cookie from the
// redirect response is carried into the note request, like a browser does.
async function xhsAttemptShortLink(shortUrl, ua) {
  try {
    const r1 = await fetch(shortUrl, {
      redirect: 'manual',
      headers: { 'User-Agent': ua, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    });
    const loc = r1.headers.get('location') || '';
    const cookie = (r1.headers.get('set-cookie') || '').split(';')[0];
    try { await r1.body?.cancel(); } catch (e) {}
    if (!loc) return '';
    return await xhsAttempt(loc, ua, cookie ? { Cookie: cookie } : {});
  } catch (e) { return ''; }
}

async function parseXiaohongshu(origin, rawUrl) {
  const isShort = /xhslink\.com/i.test(rawUrl);
  let resolved = rawUrl;
  let shortCookie = '';
  if (isShort) {
    try {
      const r1 = await fetch(rawUrl, {
        redirect: 'manual',
        headers: { 'User-Agent': UA_MOBILE, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      });
      const loc = r1.headers.get('location') || '';
      shortCookie = (r1.headers.get('set-cookie') || '').split(';')[0];
      try { await r1.body?.cancel(); } catch (e) {}
      resolved = loc || rawUrl;
    } catch (e) { resolved = rawUrl; }
  }
  const idMatch =
    resolved.match(/\/(?:explore|discovery\/item)\/([0-9a-zA-Z]+)/) ||
    rawUrl.match(/\/(?:explore|discovery\/item)\/([0-9a-zA-Z]+)/);
  const targetId = idMatch ? idMatch[1] : '';
  let token = '';
  try { token = new URL(resolved).searchParams.get('xsec_token') || ''; } catch (e) {}
  if (!token) {
    try { token = new URL(rawUrl).searchParams.get('xsec_token') || ''; } catch (e) {}
  }
  const tokenQs = token
    ? `?xsec_token=${encodeURIComponent(token)}&xsec_source=app_share`
    : '?xsec_source=app_share';
  const candidates = [];
  if (targetId) {
    candidates.push(
      `https://www.xiaohongshu.com/discovery/item/${targetId}${tokenQs}`,
      `https://www.xiaohongshu.com/explore/${targetId}${tokenQs}`
    );
  }
  if (resolved && /\/(explore|discovery\/item)\//.test(resolved) && !candidates.includes(resolved)) {
    candidates.unshift(resolved);
  }

  const batches = [
    [
      ...(isShort ? [() => xhsAttemptShortLink(rawUrl, UA_MOBILE)] : []),
      ...candidates.slice(0, 3).map((u, i) =>
        () => xhsAttempt(u, i % 2 ? UA_ANDROID : UA_MOBILE, shortCookie ? { Cookie: shortCookie } : {})),
    ],
    [
      ...(isShort ? [() => xhsAttempt(rawUrl, UA_ANDROID)] : []),
      ...candidates.slice(0, 3).map((u, i) =>
        () => xhsAttempt(u, i % 2 ? UA_MOBILE : UA_ANDROID, { Referer: 'https://www.xiaohongshu.com/' })),
    ],
  ];
  let note = null;
  for (const batch of batches) {
    if (!batch.length) continue;
    const htmls = await Promise.all(batch.map((fn) => fn()));
    for (const html of htmls) {
      note = xhsNoteFromState(extractInitialState(html), targetId) || xhsNoteFromRawHtml(html, targetId);
      if (note && (note.imageList?.length || note.video)) break;
      note = null;
    }
    if (note) break;
  }
  if (!note) {
    // Never return og:image here: for a video note that is just the cover.
    throw new Error(
      '小红书暂时没有返回这条笔记的内容（可能链接已过期、笔记已删除或需要登录），为避免下错封面没有冒充原文件。可以稍后再试，或在小红书 App 里重新复制分享链接。'
    );
  }
  const media = [];
  const streamObj = note.video?.media?.stream || {};
  const streams = streamObj.h264 || streamObj.h265 || streamObj.av1 ||
    Object.values(streamObj).find((v) => Array.isArray(v) && v.length) || [];
  if (streams.length) {
    const sorted = [...streams].sort((a, b) => (b.height || 0) - (a.height || 0));
    const variants = sorted
      .filter((st) => st.masterUrl || st.backupUrls?.[0])
      .map((st) => ({
        url: st.masterUrl || st.backupUrls[0],
        label: st.height ? `${st.height}P` : '默认画质',
        width: st.width || 0,
        height: st.height || 0,
      }));
    if (variants.length) {
      media.push(videoItem(origin, variants[0].url, {
        variants,
        thumbnail: note.imageList?.[0]?.urlDefault || note.imageList?.[0]?.url || '',
        width: variants[0].width,
        height: variants[0].height,
      }));
    }
  }
  if (!media.length && Array.isArray(note.imageList)) {
    for (const im of note.imageList) {
      const u =
        im.urlDefault ||
        im.url ||
        im.infoList?.find((x) => x.imageScene === 'H5_DTL')?.url ||
        im.infoList?.find((x) => x.imageScene === 'WB_DFT')?.url ||
        im.infoList?.[0]?.url;
      if (u) media.push(imgItem(origin, u, { width: im.width || 0, height: im.height || 0 }));
    }
  }
  if (!media.length) throw new Error('这条小红书笔记里没有找到可下载的图片或视频。');
  return {
    authorName: note.user?.nickname || note.user?.nickName || '小红书',
    authorHandle: note.user?.userId || 'xiaohongshu',
    authorAvatar: note.user?.avatar || '',
    text: [note.title, note.desc].filter(Boolean).join('\n'),
    postId: note.noteId || targetId || '',
    media,
  };
}

/* ---------------- media proxy (XHS CDNs only) ---------------- */
const MEDIA_SUFFIXES = ['.xhscdn.com', '.xiaohongshu.com', '.rednotecdn.com'];

async function handleMedia(req, res, url) {
  const target = url.searchParams.get('u') || '';
  let parsed;
  try { parsed = new URL(target); } catch (e) { return fail(req, res, '媒体地址无效。', 400); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return fail(req, res, '媒体地址无效。', 400);
  const host = parsed.hostname.toLowerCase();
  if (!MEDIA_SUFFIXES.some((s) => host === s.slice(1) || host.endsWith(s))) {
    return fail(req, res, '这个媒体域名不在允许列表里。', 403);
  }
  const headers = {
    'User-Agent': UA_DESKTOP,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    Referer: 'https://www.xiaohongshu.com/',
  };
  if (req.headers.range) headers.Range = req.headers.range;

  let upstream;
  try {
    upstream = await fetch(parsed.toString(), { headers, redirect: 'follow' });
  } catch (e) {
    return fail(req, res, '媒体文件获取失败，请重新解析。', 502);
  }
  if (!upstream.ok && upstream.status !== 206) {
    try { await upstream.body?.cancel(); } catch (e) {}
    return fail(req, res, `媒体文件获取失败（HTTP ${upstream.status}），链接可能已过期，请重新解析。`, 502);
  }
  const upstreamLen = upstream.headers.get('Content-Length');
  if (upstreamLen !== null && parseInt(upstreamLen, 10) === 0) {
    try { await upstream.body?.cancel(); } catch (e) {}
    return fail(req, res, '平台返回的文件是空的，请重新解析再试。', 502);
  }
  // Peek the first chunk so a chunked 0-byte body is also an honest error,
  // never an empty download.
  const reader = upstream.body ? upstream.body.getReader() : null;
  let first = null;
  if (reader) {
    const r = await reader.read();
    if (r.done || !r.value || r.value.length === 0) {
      return fail(req, res, '平台返回的文件是空的，请重新解析再试。', 502);
    }
    first = r.value;
  }
  const out = { ...corsHeaders(req) };
  const ct = upstream.headers.get('Content-Type');
  if (ct) out['Content-Type'] = ct;
  for (const h of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
    const v = upstream.headers.get(h);
    if (v) out[h] = v;
  }
  const name = url.searchParams.get('name');
  if (name) {
    const safe = name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
    out['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`;
  }
  res.writeHead(upstream.status, out);
  if (first) res.write(Buffer.from(first));
  if (reader) {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      if (r.value && r.value.length) res.write(Buffer.from(r.value));
    }
  }
  res.end();
}

/* ---------------- HTTP server ---------------- */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      return res.end();
    }
    // Browser calls must come from the downloader page. Requests with no
    // Origin (curl, health checks) are allowed but rate-limited; see README.
    const origin = req.headers.origin || '';
    if (origin && origin !== ALLOWED_ORIGIN) {
      return fail(req, res, '不允许的来源。', 403);
    }

    if (url.pathname === '/api/media' && req.method === 'GET') {
      if (rateLimited(req, 'media')) return fail(req, res, '请求太频繁，请稍后再试。', 429);
      return await handleMedia(req, res, url);
    }

    if ((url.pathname === '/api/parse' || url.pathname === '/') && req.method === 'POST') {
      if (rateLimited(req, 'parse')) return fail(req, res, '请求太频繁，请稍后再试。', 429);
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { return fail(req, res, '请求格式不对。', 400); }
      const rawUrl = String(body.url || '').trim();
      if (!rawUrl) return fail(req, res, '没有收到链接。', 400);
      if (!/xiaohongshu\.com|xhslink\.com/i.test(rawUrl)) {
        return fail(req, res, '国内小助手只处理小红书链接，其他平台走原来的小助手。', 400);
      }
      const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
      const host = req.headers['x-forwarded-host'] || req.headers.host || '';
      const selfOrigin = process.env.PUBLIC_ORIGIN || `${proto}://${host}`;
      try {
        const result = await parseXiaohongshu(selfOrigin, rawUrl);
        return sendJson(req, res, result);
      } catch (e) {
        return fail(req, res, e?.message || '解析失败，请稍后重试。');
      }
    }

    if (url.pathname === '/' && req.method === 'GET') {
      return sendJson(req, res, { ok: true, service: 'media-downloader-xhs-cn', parse: 'POST /api/parse' });
    }
    return fail(req, res, 'Not found', 404);
  } catch (e) {
    try { return fail(req, res, '小助手出错了，请稍后重试。', 500); } catch (_) {}
  }
});

const PORT = parseInt(process.env.PORT || '9000', 10);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`xhs-cn backend listening on 0.0.0.0:${PORT}`);
});
