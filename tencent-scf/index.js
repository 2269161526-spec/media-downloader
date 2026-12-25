// 一键解析 · 国内小助手 (Tencent Cloud SCF Web 函数, Node.js 18+)
// 国内平台：小红书 / 抖音 / 哔哩哔哩。海外平台（IG/脆/X）走 Cloudflare 海外小助手。
// POST /api/parse  {url, platform} -> {authorName, authorHandle, authorAvatar, text, postId, media:[...]}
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
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN || 'https://miaomiao1102.github.io,https://2269161526-spec.github.io').split(',').map((x) => x.trim()).filter(Boolean);
const ALLOWED_ORIGIN = ALLOWED_ORIGINS[0];

// ---- Usage reporting (total traffic counter, all users) ----
// Every byte streamed to a user is reported to the overseas helper's
// ledger so the page quota bar shows owner + friends combined against
// Aliyun's 20 GB/month free mainland traffic. Fire-and-forget: failures
// are ignored and never slow or break a download.
const USAGE_REPORT_URL = process.env.USAGE_REPORT_URL || 'https://media-downloader.miaomiao-media.workers.dev/api/usage/report';
const USAGE_SECRET = process.env.USAGE_SECRET || '';
function usageMonthKey() {
  const d = new Date(Date.now() + 8 * 3600 * 1000); // Asia/Shanghai
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function reportUsage(bytes) {
  if (!USAGE_SECRET || !bytes || bytes <= 0) return;
  try {
    fetch(USAGE_REPORT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-usage-secret': USAGE_SECRET },
      body: JSON.stringify({ bytes: Math.floor(bytes), month: usageMonthKey() }),
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  } catch (e) {}
}

function corsHeaders(req) {
  const origin = req.headers.origin || '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGIN,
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
  reportUsage(Buffer.byteLength(body));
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
    signal: opts.signal || AbortSignal.timeout(15000),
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
    ext: extra.ext || 'mp4',
    ...(extra.label ? { label: extra.label } : {}),
    ...(extra.livePhoto ? { livePhoto: true } : {}),
    ...(extra.duration ? { duration: extra.duration } : {}),
  };
}

async function resolveUrl(url, ua) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
      headers: { "User-Agent": ua || UA_MOBILE, "Accept-Language": "zh-CN,zh;q=0.9" },
    });
    // drain a little so the connection can close cleanly
    try { await res.body?.cancel(); } catch (e) {}
    return res.url || url;
  } catch (e) {
    return url;
  }
}

function ogMeta(html, prop) {
  const patterns = [
    new RegExp(`<meta[^>]+property=["']${prop}["'][^>]+content=["']([^"']*)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+property=["']${prop}["']`, "i"),
    new RegExp(`<meta[^>]+name=["']${prop}["'][^>]+content=["']([^"']*)["']`, "i"),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return decodeHtml(m[1]);
  }
  return "";
}

function audioItem(origin, url, extra = {}) {
  const clean = url.startsWith("//") ? "https:" + url : url;
  return {
    type: "audio",
    url: proxyMedia(origin, clean),
    thumbnail: extra.thumbnail ? proxyMedia(origin, extra.thumbnail) : "",
    title: extra.title || "",
    author: extra.author || "",
    duration: extra.duration || 0,
    ext: extra.ext || "mp3",
  };
}

/* ---------------- Bilibili ---------------- */
async function parseBilibili(origin, rawUrl) {
  let url = rawUrl;
  if (/b23\.tv|bili2233\.cn/i.test(url)) url = await resolveUrl(url);
  const bv = url.match(/BV[0-9A-Za-z]{10}/);
  const av = url.match(/\/video\/av(\d+)/i) || url.match(/[?&]aid=(\d+)/);
  if (!bv && !av) throw new Error("没有从链接里找到 B站视频编号（BV号），请粘贴完整的视频链接。");
  const idParam = bv ? `bvid=${bv[0]}` : `aid=${av[1]}`;
  const referer = `https://www.bilibili.com/video/${bv ? bv[0] : "av" + av[1]}`;

  // Bilibili occasionally answers 412 (risk control) to datacenter egress;
  // retry a few times rotating UA before giving up.
  let pageRes = null;
  let pageJson = null;
  for (const ua of [UA_DESKTOP, UA_MOBILE, UA_DESKTOP, UA_MOBILE]) {
    pageRes = await fetch(`https://api.bilibili.com/x/player/pagelist?${idParam}`, {
      headers: {
        "User-Agent": ua,
        Referer: "https://www.bilibili.com/",
        Accept: "application/json, text/plain, */*",
        "Accept-Language": "zh-CN,zh;q=0.9",
      },
    });
    pageJson = await pageRes.json().catch(() => null);
    if (pageJson && pageJson.code === 0 && pageJson.data?.length) break;
    if (pageRes.status !== 412 && pageRes.status !== 403) break;
  }
  if (!pageJson || pageJson.code !== 0 || !pageJson.data?.length) {
    throw new Error(`B站接口没有返回视频信息（${pageJson?.message || "HTTP " + pageRes.status}），视频可能已删除或需要登录。`);
  }
  const page = pageJson.data[0];

  // best-effort title/author from the public page meta
  let authorName = "B站UP主";
  let text = page.part || "";
  let cover = page.first_frame || "";
  try {
    const { text: html } = await fetchText(referer, { ua: UA_DESKTOP, referer: 'https://www.bilibili.com/' });
    const t = ogMeta(html, "og:title");
    if (t) text = t.replace(/_哔哩哔哩_bilibili$/, "");
    const img = ogMeta(html, "og:image");
    if (img) cover = img;
    const up = html.match(/"owner":\{"mid":\d+,"name":"([^"]+)"/) || html.match(/"up_name":"([^"]+)"/);
    if (up) authorName = decodeHtml(up[1]);
  } catch (e) {}

  const variants = [];
  for (const qn of [80, 64, 32, 16]) {
    try {
      const r = await fetch(
        `https://api.bilibili.com/x/player/playurl?${idParam}&cid=${page.cid}&qn=${qn}&fnval=1&fourk=1`,
        { headers: { "User-Agent": UA_DESKTOP, Referer: referer } }
      );
      const j = await r.json().catch(() => null);
      const durl = j?.data?.durl?.[0];
      if (j?.code === 0 && durl?.url) {
        const labelMap = { 80: "1080P", 64: "720P", 32: "480P", 16: "360P" };
        if (!variants.some((v) => v.url === durl.url || v.label === (labelMap[j.data.quality] || labelMap[qn]))) {
          variants.push({ url: durl.url, label: labelMap[j.data.quality] || labelMap[qn] || "默认画质" });
        }
        if (variants.length >= 2) break;
      }
    } catch (e) {}
  }
  if (!variants.length) {
    throw new Error("B站没有返回可下载的视频流，可能需要登录、大会员或视频已下架。");
  }
  return {
    authorName,
    authorHandle: "bilibili",
    authorAvatar: "",
    text,
    postId: bv ? bv[0] : "av" + av[1],
    media: [
      videoItem(origin, variants[0].url, {
        variants,
        thumbnail: cover,
        width: page.dimension?.width || 0,
        height: page.dimension?.height || 0,
      }),
    ],
  };
}

/* ---------------- Douyin ---------------- */
// Douyin sometimes hands back a play URL that returns HTTP 200 with a
// 0-byte body (notably image-text posts, whose play_addr points at the
// background-music mp3). Probe candidates the same way the media proxy
// will fetch them, and only offer URLs that actually return bytes.
async function probeDouyinMedia(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": UA_DESKTOP,
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        Referer: "https://www.douyin.com/",
        Range: "bytes=0-1023",
      },
      redirect: "follow",
      signal: ctrl.signal,
    });
    if (!res.ok && res.status !== 206) return false;
    const ct = res.headers.get("Content-Type") || "";
    if (/^image\//i.test(ct) || /^text\/html/i.test(ct)) return false;
    const len = res.headers.get("Content-Length");
    if (len !== null && parseInt(len, 10) === 0) return false;
    if (!res.body) return len !== null && parseInt(len, 10) > 0;
    const reader = res.body.getReader();
    const { done, value } = await reader.read();
    try { await reader.cancel(); } catch (e) {}
    return !done && !!value && value.byteLength > 0;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function douyinLooksLikeAudio(url) {
  if (!url) return false;
  let s = String(url);
  try { s = decodeURIComponent(s); } catch (e) {}
  return /\.mp3(\?|&|$)/i.test(s) || /ies-music/i.test(s);
}

async function parseDouyin(origin, rawUrl) {
  let url = rawUrl;
  if (/v\.douyin\.com/i.test(url)) url = await resolveUrl(url);
  const idMatch =
    url.match(/\/(?:video|note|slides)\/(\d{10,})/) || url.match(/modal_id=(\d{10,})/);
  if (!idMatch) throw new Error("没有从链接里找到抖音作品编号，请粘贴 App 里复制的分享链接。");
  const id = idMatch[1];
  const isNote = /\/note\/|\/slides\//.test(url);
  const shareUrl = `https://www.iesdouyin.com/share/${isNote ? "note" : "video"}/${id}/`;
  const { text: html } = await fetchText(shareUrl, { ua: UA_MOBILE });

  let data = null;
  const routerMatch = html.match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
  if (routerMatch) {
    try { data = JSON.parse(routerMatch[1]); } catch (e) {}
  }
  let item = null;
  if (data) {
    const loader = data.loaderData || {};
    for (const k of Object.keys(loader)) {
      const list = loader[k]?.videoInfoRes?.item_list || loader[k]?.aweme_detail;
      if (Array.isArray(list) && list[0]) { item = list[0]; break; }
      if (list && !Array.isArray(list)) { item = list; break; }
    }
  }
  const media = [];
  let authorName = "抖音";
  let text = "";
  let avatar = "";
  if (item) {
    authorName = item.author?.nickname || authorName;
    avatar = item.author?.avatar_thumb?.url_list?.[0] || "";
    text = item.desc || "";
    const cover = item.video?.cover?.url_list?.[0] || item.video?.origin_cover?.url_list?.[0] || "";
    const images = Array.isArray(item.images) ? item.images : [];
    // Image-text posts (aweme_type 2) still carry a video object, but its
    // play_addr is the background music (an .mp3 wrapped in the play
    // endpoint) and downloads as an empty file. The real media is images[].
    const playUri = item.video?.play_addr?.uri || "";
    const firstPlay = item.video?.play_addr?.url_list?.[0] || "";
    const isImagePost =
      item.aweme_type === 2 ||
      (images.length > 0 &&
        (douyinLooksLikeAudio(playUri) ||
          douyinLooksLikeAudio(firstPlay) ||
          !item.video?.duration ||
          !item.video?.bit_rate?.length));
    if (isImagePost && images.length) {
      for (const im of images) {
        // url_list last entry is usually the jpeg rendition; download_url_list
        // is watermarked, so prefer url_list.
        const u = im.url_list?.[im.url_list.length - 1] || im.url_list?.[0];
        if (u) {
          const ext = /\.webp(\?|$)/i.test(u) ? "webp" : /\.png(\?|$)/i.test(u) ? "png" : "jpg";
          media.push(imgItem(origin, u, { width: im.width || 0, height: im.height || 0, ext }));
        }
      }
    }
    if (!media.length && !douyinLooksLikeAudio(playUri) && !douyinLooksLikeAudio(firstPlay)) {
      // Real video: gather every candidate (bit_rate variants first, then
      // play_addr), no-watermark rewrite first, original as fallback, and
      // keep only URLs that probe as non-empty.
      const candidates = [];
      const seen = new Set();
      const addCandidate = (u, meta = {}) => {
        if (!u || douyinLooksLikeAudio(u)) return;
        for (const cand of [u.replace("playwm", "play"), u]) {
          if (seen.has(cand)) continue;
          seen.add(cand);
          candidates.push({ url: cand, ...meta });
        }
      };
      const bitRates = Array.isArray(item.video?.bit_rate) ? [...item.video.bit_rate] : [];
      bitRates.sort((a, b) => (b.bit_rate || 0) - (a.bit_rate || 0));
      for (const br of bitRates) {
        for (const u of br.play_addr?.url_list || []) {
          addCandidate(u, {
            bitrate: br.bit_rate || 0,
            width: br.play_addr?.width || item.video?.width || 0,
            height: br.play_addr?.height || item.video?.height || 0,
            label: br.gear_name || (br.play_addr?.height ? `${br.play_addr.height}p` : "默认画质"),
          });
        }
      }
      for (const u of item.video?.play_addr?.url_list || []) {
        addCandidate(u, { width: item.video?.width || 0, height: item.video?.height || 0, label: "默认画质" });
      }
      const probed = await Promise.all(
        candidates.slice(0, 8).map(async (c) => ({ ...c, ok: await probeDouyinMedia(c.url) }))
      );
      const valid = probed.filter((c) => c.ok);
      if (valid.length) {
        // One variant per quality label, best first.
        const variants = [];
        const labels = new Set();
        for (const v of valid) {
          if (labels.has(v.label)) continue;
          labels.add(v.label);
          variants.push(v);
        }
        media.push(
          videoItem(origin, variants[0].url, {
            thumbnail: cover,
            width: variants[0].width || item.video?.width || 0,
            height: variants[0].height || item.video?.height || 0,
            variants,
          })
        );
      } else if (candidates.length && !images.length) {
        throw new Error("抖音返回的视频文件是空的，暂时下不了，请稍后重新解析再试。");
      }
    }
    if (!media.length && images.length) {
      for (const im of images) {
        const u = im.url_list?.[im.url_list.length - 1] || im.url_list?.[0];
        if (u) media.push(imgItem(origin, u, { width: im.width || 0, height: im.height || 0 }));
      }
    }
  }
  // Background music as its own downloadable audio item. Douyin exposes it
  // via music.play_url, or (image posts) as the mp3 in video.play_addr.uri.
  if (item && media.length) {
    const musicCandidates = [
      ...(item.music?.play_url?.url_list || []),
      ...(item.music?.play_addr?.url_list || []),
      item.video?.play_addr?.uri || "",
    ].filter((u) => u && /^https?:\/\//i.test(u));
    for (const cand of musicCandidates) {
      const ext = /\.m4a(\?|$)/i.test(cand) ? "m4a" : /\.mp3(\?|$)/i.test(cand) ? "mp3" : "";
      if (!ext) continue;
      if (await probeDouyinMedia(cand)) {
        media.push(
          audioItem(origin, cand, {
            thumbnail:
              item.music?.cover_medium?.url_list?.[0] ||
              item.music?.cover_thumb?.url_list?.[0] ||
              item.video?.cover?.url_list?.[0] ||
              "",
            title: item.music?.title || "",
            author: item.music?.author || "",
            duration: item.music?.duration || 0,
            ext,
          })
        );
        break;
      }
    }
  }
  if (!media.length) {
    const ogVideo = ogMeta(html, "og:video") || ogMeta(html, "og:video:url");
    const ogImage = ogMeta(html, "og:image");
    text = text || ogMeta(html, "og:title") || ogMeta(html, "og:description");
    if (ogVideo && !douyinLooksLikeAudio(ogVideo)) {
      const cand = ogVideo.replace("playwm", "play");
      if (await probeDouyinMedia(cand)) media.push(videoItem(origin, cand, { thumbnail: ogImage }));
      else if (await probeDouyinMedia(ogVideo)) media.push(videoItem(origin, ogVideo, { thumbnail: ogImage }));
    }
    else if (ogImage && isNote) media.push(imgItem(origin, ogImage));
  }
  if (!media.length) {
    throw new Error("抖音没有返回作品内容，可能触发了验证或作品已删除/私密，暂时解析不了。");
  }
  return { authorName, authorHandle: "douyin", authorAvatar: avatar, text, postId: id, media };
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
  const originVideoKey = clean((seg.match(/"originVideoKey":"([^"]+)"/) || [])[1] || '');
  const imageUrls = [];
  const seenFile = new Set();
  for (const m of seg.matchAll(/"urlDefault":"([^"]+)"/g)) {
    const u = clean(m[1]);
    const key = u.split('!')[0].split('?')[0];
    if (!seenFile.has(key)) { seenFile.add(key); imageUrls.push(u); }
  }
  if (!masterUrls.length && !originVideoKey && !imageUrls.length) return null;
  const title = (seg.match(/"title":"([^"]*)"/) || [])[1] || '';
  const nick = (seg.match(/"nickName":"([^"]*)"/) || [])[1] || '';
  // Live-photo notes are type normal with per-image stream masterUrls;
  // only a real video note carries originVideoKey. Assign live streams
  // to images in order instead of mistaking them for a video note.
  const isLive = /"livePhoto":true/.test(seg) && !originVideoKey;
  return {
    noteId: targetId,
    title: decodeHtml(title),
    desc: '',
    type: originVideoKey ? 'video' : 'normal',
    user: { nickName: decodeHtml(nick), userId: 'xiaohongshu', avatar: '' },
    imageList: imageUrls.map((u, i) => isLive && masterUrls[i]
      ? { urlDefault: u, livePhoto: true, stream: { h264: [{ masterUrl: masterUrls[i], format: 'mp4' }] } }
      : { urlDefault: u }),
    video: originVideoKey
      ? {
          consumer: { originVideoKey },
          media: { stream: { h264: masterUrls.map((u) => ({ masterUrl: u })) } },
        }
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


// The imageList url/urlDefault renditions (e.g. !h5_1080jpg) carry a
// center Xiaohongshu watermark and are downscaled. The unwatermarked
// original lives at sns-img-qc.xhscdn.com/<fileId> (verified: larger
// dimensions, no watermark). Derive fileId from the note data when
// present, else from the rendition URL path
// (/<date>/<hash>/<fileId>!<style>), probe it, and only use it when it
// actually returns image bytes; otherwise keep the rendition URL.
function xhsFileId(im, fallbackUrl) {
  if (im?.fileId) return String(im.fileId).replace(/^\/+/, '');
  const raw = fallbackUrl || im?.urlDefault || im?.url || '';
  try {
    const u = new URL(raw.startsWith('//') ? 'https:' + raw : raw);
    if (u.hostname === 'ci.xiaohongshu.com') return u.pathname.replace(/^\/+/, '');
    const parts = u.pathname.split('/').filter(Boolean);
    // /<yyyymmddhhmm>/<hash>/<fileId...>!<style>
    if (parts.length >= 3 && /^\d{8,}$/.test(parts[0])) {
      return parts.slice(2).join('/').split('!')[0];
    }
    const at = parts.findIndex((x) => /^(notes_pre_post|spectrum|notes_uhdr|notes_moore)$/.test(x));
    if (at >= 0) return parts.slice(at).join('/').split('!')[0];
  } catch (e) {}
  return '';
}
async function probeXhsImage(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA_DESKTOP, Referer: 'https://www.xiaohongshu.com/', Range: 'bytes=0-1023' },
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok && res.status !== 206) { try { await res.body?.cancel(); } catch (e) {} return false; }
    const ct = res.headers.get('Content-Type') || '';
    if (!/^image\//i.test(ct) && !/octet-stream/i.test(ct)) { try { await res.body?.cancel(); } catch (e) {} return false; }
    if (!res.body) return false;
    const reader = res.body.getReader();
    const { done, value } = await reader.read();
    try { await reader.cancel(); } catch (e) {}
    return !done && !!value && value.byteLength > 0;
  } catch (e) { return false; }
}
async function xhsOriginalImage(im, fallbackUrl) {
  const fileId = xhsFileId(im, fallbackUrl);
  if (!fileId) return fallbackUrl;
  const candidate = `https://sns-img-qc.xhscdn.com/${fileId}`;
  if (candidate === fallbackUrl) return fallbackUrl;
  return (await probeXhsImage(candidate)) ? candidate : fallbackUrl;
}

// The stream.h264 masterUrl copy served to the mobile page has the
// Xiaohongshu badge + author overlay burned into the corners (verified
// by frame extraction). The unwatermarked original file lives at
// sns-video-bd.xhscdn.com/<video.consumer.originVideoKey> (verified:
// 1080x1920 HEVC, no corner marks, vs 720x1280 watermarked masterUrl).
// Probe candidates and only use one that returns real MP4 bytes
// (ftyp box). Per user instruction the watermarked stream copy is
// never returned: if the original cannot be obtained, parse fails
// with an honest error instead of silently giving a watermarked file.
async function probeXhsVideo(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA_DESKTOP, Referer: 'https://www.xiaohongshu.com/', Range: 'bytes=0-1023' },
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok && res.status !== 206) { try { await res.body?.cancel(); } catch (e) {} return false; }
    if (!res.body) return false;
    const reader = res.body.getReader();
    const { done, value } = await reader.read();
    try { await reader.cancel(); } catch (e) {}
    if (done || !value || value.byteLength < 12) return false;
    return String.fromCharCode(...value.slice(4, 8)) === 'ftyp';
  } catch (e) { return false; }
}
async function xhsOriginVideo(note) {
  const key = String(note.video?.consumer?.originVideoKey || '').replace(/^\/+/, '');
  if (!key || /[\s"'<>]/.test(key)) return null;
  let width = 0, height = 0;
  try {
    const v2 = JSON.parse(note.video?.mediaV2 || '{}');
    width = v2.video?.width || 0;
    height = v2.video?.height || 0;
  } catch (e) {}
  for (const host of ['sns-video-bd', 'sns-video-qc', 'sns-video-al', 'sns-video-hw']) {
    const candidate = `https://${host}.xhscdn.com/${key}`;
    if (await probeXhsVideo(candidate)) return { url: candidate, width, height };
  }
  return null;
}


// Live photos: imageList entries with livePhoto:true carry the motion
// component in im.stream.h264[].masterUrl (streamDesc WEB_LIVEPHOTO_*,
// rednotecdn MP4; frame-checked: small Xiaohongshu badge burned into bottom-right, no unwatermarked variant exists in note data (only WEB_LIVEPHOTO_19 h264; other hosts serve identical file)). Probe candidates
// (master + backups, h264 first for compatibility) and only return one
// that serves real MP4 bytes.
async function xhsLivePhotoVideo(im) {
  if (!im?.livePhoto || !im.stream) return null;
  const groups = [im.stream.h264, im.stream.h265, im.stream.h266, im.stream.av1]
    .filter((g) => Array.isArray(g) && g.length);
  for (const group of groups) {
    const sorted = [...group].sort((a, b) => (b.avgBitrate || b.videoBitrate || 0) - (a.avgBitrate || a.videoBitrate || 0));
    for (const st of sorted) {
      const urls = [st.masterUrl, ...(st.backupUrls || [])].filter(Boolean);
      for (const u of urls) {
        const clean = u.startsWith('//') ? 'https:' + u : u.replace(/^http:/, 'https:');
        if (await probeXhsVideo(clean)) {
          return {
            url: clean,
            width: st.width || im.width || 0,
            height: st.height || im.height || 0,
            duration: st.duration ? Math.round(st.duration / 1000) : 0,
            ext: (st.format || 'mp4').toLowerCase() === 'mov' ? 'mov' : 'mp4',
          };
        }
      }
    }
  }
  return null;
}

async function parseXiaohongshu(origin, rawUrl) {
  const isShort = /xhslink\.(com|cn)/i.test(rawUrl);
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
  const isVideoNote = note.type === 'video' || streams.length > 0 ||
    !!note.video?.consumer?.originVideoKey;
  if (isVideoNote) {
    // Only the unwatermarked original is offered (user instruction:
    // no watermarked variant at all). The stream masterUrl copy has
    // the Xiaohongshu badge + author overlay burned in, so it is
    // never returned, not even as a fallback.
    const originVideo = await xhsOriginVideo(note);
    if (!originVideo) {
      throw new Error(
        '这条视频暂时拿不到无水印原画，为避免给你带水印的版本就没有返回。可以稍后再试，或在小红书 App 里重新复制分享链接。'
      );
    }
    const variants = [{
      url: originVideo.url,
      label: originVideo.height ? `原画${Math.min(originVideo.width || originVideo.height, originVideo.height)}P · 无水印` : '原画 · 无水印',
      width: originVideo.width,
      height: originVideo.height,
    }];
    media.push(videoItem(origin, variants[0].url, {
      variants,
      thumbnail: await xhsOriginalImage(note.imageList?.[0], note.imageList?.[0]?.urlDefault || note.imageList?.[0]?.url || ''),
      width: variants[0].width,
      height: variants[0].height,
    }));
  }
  if (!media.length && Array.isArray(note.imageList)) {
    const picked = note.imageList.map((im) => ({
      im,
      u:
        im.urlDefault ||
        im.url ||
        im.infoList?.find((x) => x.imageScene === 'H5_DTL')?.url ||
        im.infoList?.find((x) => x.imageScene === 'WB_DFT')?.url ||
        im.infoList?.[0]?.url,
    })).filter((x) => x.u);
    const originals = await Promise.all(picked.map((x) => xhsOriginalImage(x.im, x.u)));
    const lives = await Promise.all(picked.map((x) => xhsLivePhotoVideo(x.im)));
    picked.forEach((x, i) => {
      media.push(imgItem(origin, originals[i], { width: x.im.width || 0, height: x.im.height || 0 }));
      const live = lives[i];
      if (live) {
        media.push(videoItem(origin, live.url, {
          variants: [{ url: live.url, label: '实况视频', width: live.width, height: live.height }],
          thumbnail: originals[i],
          width: live.width,
          height: live.height,
          label: '实况视频',
          livePhoto: true,
          duration: live.duration,
          ext: live.ext,
        }));
      }
    });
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

/* ---------------- media proxy (domestic platform CDNs only) ---------------- */
const MEDIA_SUFFIXES = [
  '.xhscdn.com', '.xiaohongshu.com', '.rednotecdn.com',
  '.douyinvod.com', '.douyinpic.com', '.douyinstatic.com', '.byteimg.com', '.bytecdn.cn', '.snssdk.com', '.amemv.com', '.ixigua.com',
  '.bilivideo.com', '.bilivideo.cn', '.hdslb.com', '.akamaized.net',
];
function refererFor(host) {
  if (host.endsWith('.bilivideo.com') || host.endsWith('.bilivideo.cn') || host.endsWith('.hdslb.com') || host.endsWith('.akamaized.net'))
    return 'https://www.bilibili.com/';
  if (/douyin|byteimg|snssdk|amemv|ixigua/.test(host)) return 'https://www.douyin.com/';
  return 'https://www.xiaohongshu.com/';
}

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
    Referer: refererFor(host),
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
  let ct = upstream.headers.get('Content-Type');
  // XHS original-video CDN serves MP4 as octet-stream; normalize so
  // browsers preview/save it as video.
  if (ct && /octet-stream/i.test(ct) && /^sns-video-/.test(host)) ct = 'video/mp4';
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
  let sentBytes = 0;
  let reported = false;
  const reportOnce = () => { if (!reported) { reported = true; reportUsage(sentBytes); } };
  res.once('finish', reportOnce);
  res.once('close', reportOnce);
  try {
    if (first) { sentBytes += first.length; res.write(Buffer.from(first)); }
    if (reader) {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        if (r.value && r.value.length) { sentBytes += r.value.length; res.write(Buffer.from(r.value)); }
      }
    }
  } catch (e) {
    // Client went away mid-stream; bytes already sent still count.
    reportOnce();
    try { res.end(); } catch (_) {}
    return;
  }
  res.end();
}

function detectPlatform(url, given) {
  if (given && given !== 'unknown') return given;
  if (/bilibili\.com|b23\.tv|bili2233\.cn/i.test(url)) return 'bilibili';
  if (/xiaohongshu\.com|xhslink\.(com|cn)/i.test(url)) return 'xiaohongshu';
  if (/douyin\.com|iesdouyin\.com/i.test(url)) return 'douyin';
  if (/instagram\.com/i.test(url)) return 'instagram';
  if (/threads\.(net|com)/i.test(url)) return 'threads';
  if (/(twitter|x)\.com/i.test(url)) return 'twitter';
  return given || 'unknown';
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
    if (origin && !ALLOWED_ORIGINS.includes(origin)) {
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
      const platform = detectPlatform(rawUrl, body.platform);
      if (!['xiaohongshu', 'douyin', 'bilibili'].includes(platform)) {
        return fail(req, res, '国内小助手只处理小红书、抖音、B站链接，海外平台走海外小助手。', 400);
      }
      const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
      const host = req.headers['x-forwarded-host'] || req.headers.host || '';
      const selfOrigin = process.env.PUBLIC_ORIGIN || `${proto}://${host}`;
      try {
        let result;
        if (platform === 'douyin') result = await parseDouyin(selfOrigin, rawUrl);
        else if (platform === 'bilibili') result = await parseBilibili(selfOrigin, rawUrl);
        else result = await parseXiaohongshu(selfOrigin, rawUrl);
        return sendJson(req, res, result);
      } catch (e) {
        return fail(req, res, e?.message || '解析失败，请稍后重试。');
      }
    }

    if (url.pathname === '/' && req.method === 'GET') {
      return sendJson(req, res, { ok: true, service: 'media-downloader-cn', parse: 'POST /api/parse' });
    }
    return fail(req, res, 'Not found', 404);
  } catch (e) {
    try { return fail(req, res, '小助手出错了，请稍后重试。', 500); } catch (_) {}
  }
});

const PORT = parseInt(process.env.PORT || '9000', 10);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`cn backend listening on 0.0.0.0:${PORT}`);
});
