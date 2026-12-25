// 一键解析 · 多平台媒体保存 —— 解析后端 (Cloudflare Worker)
// POST /api/parse  {url, platform} -> {authorName, authorHandle, authorAvatar, text, postId, media:[...]}
// GET  /api/media?u=<encoded media url>&name=<filename> -> proxied file with CORS + Content-Disposition
// GET  /api/usage -> {month, bytes, quotaBytes} domestic-helper total traffic this month (all users)
// POST /api/usage/report {bytes, month} + x-usage-secret header -> increments the counter (server only)
// POST /api/usage/report-page {bytes} (page Origin only) -> page-side download reporting, primary counter source
// Only public pages / public endpoints are used. No cookies, no login bypass.
// Usage counter lives in KV binding USAGE_KV; the shared secret is the
// USAGE_SECRET Worker secret binding. Neither value is in this repo file:
// deployed bindings carry them, this file only reads env.

const UA_DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const UA_MOBILE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const UA_ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Range",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Content-Disposition, Content-Type",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}
function fail(message, status = 422) {
  return json({ error: message }, status);
}

/* ---------------- Domestic-helper usage counter ---------------- */
// The page reports actual downloaded bytes here after each domestic
// download (Aliyun FC -> workers.dev server reporting proved unreliable),
// so the page can show one total for everybody (owner + friends)
// against Aliyun's 20 GB/month free mainland traffic. KV is eventually
// consistent and increments are read-modify-write, so under heavy
// concurrency a report can be lost: this is a close estimate, not billing.
const USAGE_QUOTA_BYTES = 20 * 1024 * 1024 * 1024;
const USAGE_PAGE_ORIGINS = ["https://miaomiao1102.github.io", "https://2269161526-spec.github.io"];
const USAGE_PAGE_ORIGIN = USAGE_PAGE_ORIGINS[0];

function usageMonthKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit",
  }).formatToParts(date);
  const y = parts.find((p) => p.type === "year").value;
  const m = parts.find((p) => p.type === "month").value;
  return `${y}-${m}`;
}
function usageJson(data, status = 200, origin = "") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": USAGE_PAGE_ORIGINS.includes(origin) ? origin : USAGE_PAGE_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Accept, Range",
      "Cache-Control": "no-store",
      Vary: "Origin",
    },
  });
}
async function handleUsageGet(request, env) {
  const origin = request.headers.get("Origin") || "";
  if (origin && !USAGE_PAGE_ORIGINS.includes(origin)) {
    return usageJson({ error: "不允许的来源。" }, 403, origin);
  }
  if (!env || !env.USAGE_KV) return usageJson({ error: "用量账本未配置。" }, 500);
  const month = usageMonthKey();
  const raw = await env.USAGE_KV.get(`usage:${month}`);
  const bytes = Math.max(0, parseInt(raw || "0", 10) || 0);
  return usageJson({ month, bytes, quotaBytes: USAGE_QUOTA_BYTES }, 200, origin);
}
async function handleUsageReport(request, env) {
  if (!env || !env.USAGE_KV || !env.USAGE_SECRET) {
    return usageJson({ error: "用量账本未配置。" }, 500);
  }
  if ((request.headers.get("x-usage-secret") || "") !== env.USAGE_SECRET) {
    return usageJson({ error: "不允许。" }, 403);
  }
  let body;
  try { body = await request.json(); } catch (e) { return usageJson({ error: "请求格式不对。" }, 400); }
  const bytes = Math.floor(Number(body.bytes) || 0);
  if (bytes <= 0 || bytes > 2 * 1024 * 1024 * 1024) {
    return usageJson({ error: "字节数无效。" }, 400);
  }
  const month = /^\d{4}-\d{2}$/.test(String(body.month || "")) ? String(body.month) : usageMonthKey();
  const key = `usage:${month}`;
  const current = Math.max(0, parseInt((await env.USAGE_KV.get(key)) || "0", 10) || 0);
  const total = current + bytes;
  await env.USAGE_KV.put(key, String(total));
  return usageJson({ month, bytes: total, quotaBytes: USAGE_QUOTA_BYTES });
}

async function handleUsageReportPage(request, env) {
  const origin = request.headers.get("Origin") || "";
  if (!USAGE_PAGE_ORIGINS.includes(origin)) {
    return usageJson({ error: "不允许的来源。" }, 403, origin);
  }
  if (!env || !env.USAGE_KV) return usageJson({ error: "用量账本未配置。" }, 500);
  let body;
  try { body = await request.json(); } catch (e) { return usageJson({ error: "请求格式不对。" }, 400); }
  const bytes = Math.floor(Number(body.bytes) || 0);
  if (bytes <= 0 || bytes > 500 * 1024 * 1024) {
    return usageJson({ error: "字节数无效。" }, 400);
  }
  const month = usageMonthKey();
  const key = `usage:${month}`;
  const current = Math.max(0, parseInt((await env.USAGE_KV.get(key)) || "0", 10) || 0);
  const total = current + bytes;
  await env.USAGE_KV.put(key, String(total));
  return usageJson({ month, bytes: total, quotaBytes: USAGE_QUOTA_BYTES }, 200, origin);
}

function decodeHtml(s) {
  if (!s) return "";
  return String(s)
    .replace(/\\u002F/gi, "/")
    .replace(/\\u0026/gi, "&")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

async function fetchText(url, opts = {}) {
  const res = await fetch(url, {
    redirect: "follow",
    headers: {
      "User-Agent": opts.ua || UA_DESKTOP,
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      Accept: opts.accept || "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      ...(opts.referer ? { Referer: opts.referer } : {}),
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  return { res, text, finalUrl: res.url || url };
}

async function resolveUrl(url, ua) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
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

function proxyMedia(origin, rawUrl, filename) {
  if (!rawUrl) return rawUrl;
  let u = rawUrl.startsWith("//") ? "https:" + rawUrl : rawUrl;
  if (u.startsWith("http://")) u = "https://" + u.slice(7);
  const q = new URLSearchParams({ u });
  if (filename) q.set("name", filename);
  return `${origin}/api/media?${q.toString()}`;
}

function imgItem(origin, url, extra = {}) {
  const clean = url.startsWith("//") ? "https:" + url : url;
  return {
    type: "image",
    url: proxyMedia(origin, clean),
    thumbnail: proxyMedia(origin, extra.thumbnail || clean),
    width: extra.width || 0,
    height: extra.height || 0,
    ext: extra.ext || "jpg",
  };
}
function videoItem(origin, url, extra = {}) {
  const clean = url.startsWith("//") ? "https:" + url : url;
  const variants = (extra.variants && extra.variants.length
    ? extra.variants
    : [{ url: clean, label: extra.label || "默认画质", width: extra.width || 0, height: extra.height || 0 }]
  ).map((v) => ({
    url: proxyMedia(origin, v.url.startsWith("//") ? "https:" + v.url : v.url),
    bitrate: v.bitrate || 0,
    width: v.width || 0,
    height: v.height || 0,
    label: v.label || "默认画质",
  }));
  return {
    type: "video",
    url: variants[0].url,
    thumbnail: extra.thumbnail ? proxyMedia(origin, extra.thumbnail) : "",
    variants,
    width: extra.width || variants[0].width || 0,
    height: extra.height || variants[0].height || 0,
    ext: "mp4",
  };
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
    const { text: html } = await fetchText(referer, { referer: "https://www.bilibili.com/" });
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
        if (!variants.some((v) => v.url === durl.url)) {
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

/* ---------------- Xiaohongshu ---------------- */
function extractInitialState(html) {
  const marker = "window.__INITIAL_STATE__=";
  const i = html.indexOf(marker);
  if (i < 0) return null;
  let s = html.slice(i + marker.length);
  const end = s.indexOf("</script>");
  if (end > 0) s = s.slice(0, end);
  s = s.trim().replace(/;$/, "");
  // the state contains literal `undefined` values
  s = s.replace(/([:,\[])undefined(?=[,}\]])/g, "$1null");
  try {
    return JSON.parse(s);
  } catch (e) {
    return null;
  }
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
  // Last resort: bounded recursive search for the target note object.
  const seen = new Set();
  const walk = (o, depth) => {
    if (!o || typeof o !== "object" || depth > 7 || seen.has(o)) return null;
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

// If __INITIAL_STATE__ will not parse, pull the target note's media URLs
// straight out of the raw HTML, scoped to the segment around its noteId so
// related-note covers are not picked up. Never falls back to og:image.
function xhsNoteFromRawHtml(html, targetId) {
  if (!html || !targetId) return null;
  const at = html.indexOf(`"noteId":"${targetId}"`);
  if (at < 0) return null;
  const seg = html.slice(Math.max(0, at - 20000), at + 200000);
  const clean = (u) => decodeHtml(u).replace(/\\u002F/gi, "/");
  const masterUrls = [...seg.matchAll(/"masterUrl":"([^"]+)"/g)].map((m) => clean(m[1]));
  const imageUrls = [];
  const seenFile = new Set();
  for (const m of seg.matchAll(/"urlDefault":"([^"]+)"/g)) {
    const u = clean(m[1]);
    const key = u.split("!")[0].split("?")[0];
    if (!seenFile.has(key)) { seenFile.add(key); imageUrls.push(u); }
  }
  if (!masterUrls.length && !imageUrls.length) return null;
  const title = (seg.match(/"title":"([^"]*)"/) || [])[1] || "";
  const nick = (seg.match(/"nickName":"([^"]*)"/) || [])[1] || "";
  return {
    noteId: targetId,
    title: decodeHtml(title),
    desc: "",
    type: masterUrls.length ? "video" : "normal",
    user: { nickName: decodeHtml(nick), userId: "xiaohongshu", avatar: "" },
    imageList: imageUrls.map((u) => ({ urlDefault: u })),
    video: masterUrls.length
      ? { media: { stream: { h264: masterUrls.map((u) => ({ masterUrl: u })) } } }
      : null,
  };
}

async function xhsAttempt(url, ua, extraHeaders) {
  try {
    const { text } = await fetchText(url, { ua, headers: extraHeaders || {} });
    return text || "";
  } catch (e) {
    return "";
  }
}

// Follow the short link manually so the site-set acw_tc cookie from the
// redirect response is carried into the note request, like a browser does.
async function xhsAttemptShortLink(shortUrl, ua) {
  try {
    const r1 = await fetch(shortUrl, {
      redirect: "manual",
      headers: { "User-Agent": ua, "Accept-Language": "zh-CN,zh;q=0.9" },
    });
    const loc = r1.headers.get("location") || "";
    const cookie = (r1.headers.get("set-cookie") || "").split(";")[0];
    try { await r1.body?.cancel(); } catch (e) {}
    if (!loc) return "";
    return await xhsAttempt(loc, ua, cookie ? { Cookie: cookie } : {});
  } catch (e) {
    return "";
  }
}

async function parseXiaohongshu(origin, rawUrl) {
  const isShort = /xhslink\.com/i.test(rawUrl);
  // From overseas egress the short link ultimately redirects to a rednote
  // login-error page, losing the note id/token. Capture the first redirect
  // target manually — it carries /discovery/item/<id>?xsec_token=... — and
  // build candidates from that instead of the final login URL.
  let resolved = rawUrl;
  let shortCookie = "";
  if (isShort) {
    try {
      const r1 = await fetch(rawUrl, {
        redirect: "manual",
        headers: { "User-Agent": UA_MOBILE, "Accept-Language": "zh-CN,zh;q=0.9" },
      });
      const loc = r1.headers.get("location") || "";
      shortCookie = (r1.headers.get("set-cookie") || "").split(";")[0];
      try { await r1.body?.cancel(); } catch (e) {}
      resolved = loc || (await resolveUrl(rawUrl));
    } catch (e) {
      resolved = await resolveUrl(rawUrl);
    }
  }
  const idMatch =
    resolved.match(/\/(?:explore|discovery\/item)\/([0-9a-zA-Z]+)/) ||
    rawUrl.match(/\/(?:explore|discovery\/item)\/([0-9a-zA-Z]+)/);
  const targetId = idMatch ? idMatch[1] : "";
  let token = "";
  try { token = new URL(resolved).searchParams.get("xsec_token") || ""; } catch (e) {}
  if (!token) {
    try { token = new URL(rawUrl).searchParams.get("xsec_token") || ""; } catch (e) {}
  }
  const tokenQs = token
    ? `?xsec_token=${encodeURIComponent(token)}&xsec_source=app_share`
    : "?xsec_source=app_share";
  const candidates = [];
  if (targetId) {
    candidates.push(
      `https://www.xiaohongshu.com/discovery/item/${targetId}${tokenQs}`,
      `https://www.xiaohongshu.com/explore/${targetId}${tokenQs}`,
      `https://www.rednote.com/explore/${targetId}${tokenQs}`,
      `https://www.rednote.com/discovery/item/${targetId}${tokenQs}`
    );
  }
  if (resolved && /\/(explore|discovery\/item)\//.test(resolved) && !candidates.includes(resolved)) candidates.unshift(resolved);

  // Xiaohongshu serving from datacenter egress is flaky: the same link can
  // return the full note, a login shell, or only og tags depending on UA /
  // URL variant / moment. Try batches in parallel, like Threads/IG.
  // Keep total attempts modest: each redirect counts as a subrequest and
  // the free Worker plan caps them per invocation.
  const batches = [
    [
      ...(isShort ? [() => xhsAttemptShortLink(rawUrl, UA_MOBILE)] : []),
      ...candidates.slice(0, 3).map((u, i) =>
        () => xhsAttempt(u, i % 2 ? UA_ANDROID : UA_MOBILE, shortCookie ? { Cookie: shortCookie } : {})),
    ],
    [
      ...(isShort ? [() => xhsAttempt(rawUrl, UA_ANDROID)] : []),
      ...candidates.slice(0, 3).map((u, i) =>
        () => xhsAttempt(u, i % 2 ? UA_MOBILE : UA_ANDROID, { Referer: "https://www.xiaohongshu.com/" })),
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
    // Never return og:image here: for a video note that is just the cover,
    // and downloading it looks like "the video saved as a picture".
    throw new Error(
      "小红书把解析小助手拦在登录页了（小助手在海外服务器上，小红书对海外访问要求登录），暂时拿不到笔记原图/视频，为避免下错封面没有冒充原文件。可以稍后再试，或先在小红书 App 里打开保存。"
    );
  }
  const media = [];
  const video = note.video;
  const streamObj = video?.media?.stream || {};
  const streams = streamObj.h264 || streamObj.h265 || streamObj.av1 ||
    Object.values(streamObj).find((v) => Array.isArray(v) && v.length) || [];
  if (streams.length) {
    const sorted = [...streams].sort((a, b) => (b.height || 0) - (a.height || 0));
    const variants = sorted
      .filter((st) => st.masterUrl || st.backupUrls?.[0])
      .map((st) => ({
        url: st.masterUrl || st.backupUrls[0],
        label: st.height ? `${st.height}P` : "默认画质",
        width: st.width || 0,
        height: st.height || 0,
      }));
    if (variants.length) {
      media.push(
        videoItem(origin, variants[0].url, {
          variants,
          thumbnail: note.imageList?.[0]?.urlDefault || note.imageList?.[0]?.url || "",
          width: variants[0].width,
          height: variants[0].height,
        })
      );
    }
  }
  if (!media.length && Array.isArray(note.imageList)) {
    for (const im of note.imageList) {
      const u =
        im.urlDefault ||
        im.url ||
        im.infoList?.find((x) => x.imageScene === "H5_DTL")?.url ||
        im.infoList?.find((x) => x.imageScene === "WB_DFT")?.url ||
        im.infoList?.[0]?.url;
      if (u) media.push(imgItem(origin, u, { width: im.width || 0, height: im.height || 0 }));
    }
  }
  if (!media.length) throw new Error("这条小红书笔记里没有找到可下载的图片或视频。");
  return {
    authorName: note.user?.nickname || note.user?.nickName || "小红书",
    authorHandle: note.user?.userId || "xiaohongshu",
    authorAvatar: note.user?.avatar || "",
    text: [note.title, note.desc].filter(Boolean).join("\n"),
    postId: note.noteId || targetId || "",
    media,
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

/* ---------------- Instagram ---------------- */
// Public pages only, no cookies / login bypass. Same pattern as Threads:
// share short links (/share/<code>) redirect to /p/<code>/ or /reel/<code>/,
// and crawler UAs usually get og tags plus the embedded post JSON
// (image_versions2 / video_versions / carousel_media), while desktop/mobile
// often get a JS shell. Never return the og:image cover as media for a
// video post — that is the "video downloads as a picture" bug.
function igSegment(html, code) {
  const needle = `"code":"${code}"`;
  let idx = -1;
  let from = 0;
  // The target post object has "taken_at" right after its code; earlier
  // mentions (chaining/related lists) do not.
  while (true) {
    const i = html.indexOf(needle, from);
    if (i < 0) break;
    if (html.slice(i, i + 300).includes('"taken_at"')) { idx = i; break; }
    if (idx < 0) idx = i;
    from = i + needle.length;
  }
  if (idx < 0) return "";
  // Owner/user object sits just before "code".
  const start = Math.max(0, idx - 4000);
  let end = Math.min(html.length, idx + 500000);
  const commentsAt = html.indexOf('"comments_connection"', idx);
  if (commentsAt > idx && commentsAt < end) end = commentsAt;
  return html.slice(start, end);
}

function igFirstCandidate(seg) {
  const m = seg.match(/"candidates":\[\{"url":"([^"]+)"/);
  return m ? cleanMediaUrl(m[1]) : "";
}

function extractIgEmbedded(origin, html, code) {
  const seg = igSegment(html, code);
  if (!seg) return null;
  // Fields after the target "code" belong to this post; the 4000 chars
  // before it are only for the owner object.
  const afterCode = seg.slice(seg.indexOf(`"code":"${code}"`));
  const mediaTypeM = afterCode.match(/"media_type":(\d+)/);
  const mediaType = mediaTypeM ? Number(mediaTypeM[1]) : 0;

  const media = [];
  const carouselAt = afterCode.indexOf('"carousel_media":[');
  if (carouselAt >= 0 && mediaType === 8) {
    let sub = afterCode.slice(carouselAt);
    const capAt = sub.indexOf('"caption":{');
    if (capAt > 0) sub = sub.slice(0, capAt);
    const blocks = [];
    for (const m of sub.matchAll(/"candidates":\[\{"url":"([^"]+)"/g))
      blocks.push({ at: m.index, kind: "image", url: cleanMediaUrl(m[1]) });
    for (const m of sub.matchAll(/"video_versions":\[/g)) {
      const rest = sub.slice(m.index + m[0].length);
      const cut = rest.search(/"image_versions2"|"video_versions"/);
      blocks.push({ at: m.index, kind: "video", variants: videoVariants(cut > 0 ? rest.slice(0, cut) : rest) });
    }
    blocks.sort((a, b) => a.at - b.at);
    const seenNames = new Set();
    for (const b of blocks) {
      if (b.kind === "image") {
        const name = (b.url.split("/").pop() || "").split("?")[0];
        if (name && seenNames.has(name)) continue;
        if (name) seenNames.add(name);
        media.push({ type: "image", url: b.url });
      } else if (b.variants.length) {
        const thumb = media.length && media[media.length - 1].type === "image"
          ? media.pop().url : "";
        media.push({ type: "video", url: b.variants[0].url, variants: b.variants, thumbnail: thumb });
      }
    }
  } else {
    const variants = afterCode.includes('"video_versions"') ? videoVariants(afterCode) : [];
    if (variants.length) {
      media.push({ type: "video", url: variants[0].url, variants, thumbnail: igFirstCandidate(afterCode) });
    } else if (mediaType !== 2) {
      // media_type 2 = video: its image candidate is only the cover.
      const img = igFirstCandidate(afterCode);
      if (img) media.push({ type: "image", url: img });
    }
  }
  if (!media.length) return null;

  const userM = seg.match(/"username":"([^"]+)"/);
  const nameM = seg.match(/"full_name":"([^"]*)"/);
  const picM = seg.match(/"profile_pic_url":"([^"]+)"/) || seg.match(/"profile_image_uri":"([^"]+)"/);
  const capM = afterCode.match(/"caption":\{[^{}]*?"text":"((?:[^"\\]|\\.)*)"/);
  let caption = "";
  if (capM) {
    try { caption = JSON.parse(`"${capM[1]}"`); } catch (e) { caption = capM[1]; }
  }
  return {
    authorName: (nameM && nameM[1]) || (userM && userM[1]) || "Instagram",
    authorHandle: userM ? userM[1] : "instagram",
    authorAvatar: picM ? proxyMedia(origin, cleanMediaUrl(picM[1])) : "",
    text: caption,
    media: media.slice(0, 20).map((m) => m.type === "video"
      ? videoItem(origin, m.url, { variants: m.variants, thumbnail: m.thumbnail || "" })
      : imgItem(origin, m.url)),
  };
}

async function parseInstagram(origin, rawUrl) {
  let url = rawUrl;
  // Share short links redirect to the canonical post/reel URL. Mobile UA
  // follows the redirect; desktop often stays on the share page.
  if (/instagram\.com\/share\/(?!(?:reel|reels|p|tv)\/)/i.test(url)) {
    // Redirect serving is flaky per UA; try several in parallel.
    for (let round = 0; round < 2 && /instagram\.com\/share\//i.test(url); round++) {
      const finals = await Promise.all(
        [UA_MOBILE, UA_GOOGLEBOT, UA_FB, UA_BINGBOT].map((ua) => resolveUrl(url, ua))
      );
      const hit = finals.find((u) => /instagram\.com\/(?:[^/?#]+\/)?(?:p|reel|reels|tv)\//i.test(u));
      if (hit) url = hit;
    }
  }
  const codeMatch = url.match(/instagram\.com\/(?:share\/)?(?:[^/?#]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i)
    || url.match(/instagram\.com\/share\/([A-Za-z0-9_-]+)/i);
  if (!codeMatch) {
    throw new Error("这条 IG 分享链接没能展开成帖子地址，可能已失效。链接本身已识别，可以复制原链接在 IG 里打开。");
  }
  const kind = codeMatch.length > 2 ? codeMatch[1].toLowerCase() : "";
  const code = codeMatch.length > 2 ? codeMatch[2] : codeMatch[1];
  const isVideoKind = kind === "reel" || kind === "reels" || kind === "tv";
  const canonical = `https://www.instagram.com/${isVideoKind ? "reel" : "p"}/${code}/`;
  const pCanonical = `https://www.instagram.com/p/${code}/`;

  const en = { headers: { "Accept-Language": "en-US,en;q=0.9" } };
  const batches = [
    [[canonical, UA_GOOGLEBOT], [canonical, UA_FB], [canonical, UA_BINGBOT], [pCanonical, UA_GOOGLEBOT]],
    [[canonical, UA_GOOGLEBOT_FULL], [pCanonical, UA_FB], [canonical, UA_MOBILE], [pCanonical, UA_BINGBOT]],
    [[canonical, UA_GOOGLEBOT, en], [pCanonical, UA_GOOGLEBOT_FULL], [canonical + "?hl=en", UA_BINGBOT], [canonical, UA_FB, en]],
  ];
  let imageOnlyEmbedded = null;
  let ogVideoFallback = null;
  let ogImageFallback = null;
  let sawOgImage = false;

  for (let b = 0; b < batches.length; b++) {
    const pages = await Promise.all(batches[b].map(async ([u, ua, extra]) => {
      try {
        const { text } = await fetchText(u, { ua, ...(extra || {}) });
        return text || "";
      } catch (e) { return ""; }
    }));

    for (const html of pages) {
      if (!html) continue;
      const embedded = extractIgEmbedded(origin, html, code);
      if (embedded) {
        if (embedded.media.some((m) => m.type === "video")) {
          return { ...embedded, postId: code };
        }
        if (!imageOnlyEmbedded) imageOnlyEmbedded = embedded;
      }
      const ogVideo = cleanMediaUrl(ogMeta(html, "og:video") || ogMeta(html, "og:video:secure_url"));
      if (ogVideo && !ogVideoFallback) {
        ogVideoFallback = {
          authorName: "Instagram", authorHandle: "instagram", authorAvatar: "",
          text: ogMeta(html, "og:title") || "", postId: code,
          media: [videoItem(origin, ogVideo, { thumbnail: cleanMediaUrl(ogMeta(html, "og:image")) })],
        };
      }
      const ogImage = cleanMediaUrl(ogMeta(html, "og:image"));
      if (ogImage) {
        sawOgImage = true;
        if (!ogImageFallback) {
          ogImageFallback = {
            authorName: "Instagram", authorHandle: "instagram", authorAvatar: "",
            text: ogMeta(html, "og:title") || "", postId: code,
            media: [imgItem(origin, ogImage)],
          };
        }
      }
    }

    if (ogVideoFallback) return ogVideoFallback;
    // Image-only embedded might be a genuine photo post or a video post
    // whose video_versions were missing in that serving; give it another
    // batch before trusting it. For reel/tv links never trust it.
    if (imageOnlyEmbedded && !isVideoKind && b >= 1) {
      return { ...imageOnlyEmbedded, postId: code };
    }
  }
  if (imageOnlyEmbedded && !isVideoKind) return { ...imageOnlyEmbedded, postId: code };

  // Embed page fallback (works for some public posts without login).
  try {
    const { text: html } = await fetchText(
      `https://www.instagram.com/p/${code}/embed/captioned/`,
      { ua: UA_DESKTOP, referer: "https://www.instagram.com/" }
    );
    const embedded = extractIgEmbedded(origin, html, code);
    if (embedded && (embedded.media.some((m) => m.type === "video") || !isVideoKind)) {
      return { ...embedded, postId: code };
    }
    const media = [];
    const seen = new Set();
    for (const m of html.matchAll(/"video_url":"([^"]+)"/g)) {
      const clean = cleanMediaUrl(m[1]);
      if (clean && !seen.has(clean)) { seen.add(clean); media.push(videoItem(origin, clean, {})); }
    }
    if (media.length) {
      const userM = html.match(/"username":"([^"]+)"/);
      return {
        authorName: userM ? userM[1] : "Instagram",
        authorHandle: userM ? userM[1] : "instagram",
        authorAvatar: "", text: ogMeta(html, "og:title") || "",
        postId: code, media: media.slice(0, 20),
      };
    }
  } catch (e) {}

  if (isVideoKind && sawOgImage) {
    throw new Error("IG 这次只返回了视频封面、没返回视频本身，为避免把封面当成视频下错，请点「重新尝试」再解析一次。");
  }
  if (ogImageFallback && !isVideoKind) return ogImageFallback;
  throw new Error("IG 要求登录后才能查看这条帖子，公开页面拿不到媒体，暂时解析不了。私密账号和快拍也下不了。链接本身已识别，可以复制原链接在 IG 里打开。");
}

/* ---------------- Threads ---------------- */
// Public pages only, no cookies / login bypass. Threads serves different
// shells per UA: crawler UAs (Googlebot / facebookexternalhit) usually get
// og tags and often the embedded post JSON; desktop/mobile often get a JS
// shell. Try several, prefer embedded media, fall back to og tags.
const UA_GOOGLEBOT = "Googlebot/2.1 (+http://www.google.com/bot.html)";
const UA_GOOGLEBOT_FULL =
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const UA_BINGBOT =
  "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)";
const UA_FB = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";

function cleanMediaUrl(u) {
  if (!u) return "";
  let s = String(u)
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&");
  return s.trim();
}

function threadsSegment(html, postCode) {
  if (!postCode) return html;
  const needle = `"code":"${postCode}"`;
  let idx = html.indexOf(needle);
  if (idx < 0) return "";
  // The post object starts at its "media":{ ... } wrapper before "code".
  let start = html.lastIndexOf('"media":{', idx);
  if (start < 0 || idx - start > 120000) start = Math.max(0, idx - 60000);
  // "taken_at" sits near the end of the same post object (after caption);
  // replies/related posts come after it.
  let end = html.indexOf('"taken_at"', idx);
  if (end < 0 || end - idx > 250000) end = Math.min(html.length, idx + 150000);
  else end += 200;
  return html.slice(start, end);
}

function firstImageCandidate(seg) {
  const m = seg.match(/"image_versions2":\{"candidates":\[\{"url":"([^"]+)"/);
  return m ? cleanMediaUrl(m[1]) : "";
}

function videoVariants(block) {
  const out = [];
  for (const m of block.matchAll(/\{"type":\d+,"url":"([^"]+)"(?:,"height":(\d+),"width":(\d+))?/g)) {
    const url = cleanMediaUrl(m[1]);
    if (url && !out.some((v) => v.url === url)) {
      out.push({
        url,
        width: Number(m[3] || 0),
        height: Number(m[2] || 0),
        label: m[2] ? `${m[2]}p` : "默认画质",
      });
    }
  }
  out.sort((a, b) => b.height - a.height);
  return out;
}

// Extract media scoped to the target post object inside embedded JSON.
function extractThreadsEmbedded(origin, html, postCode) {
  const seg = threadsSegment(html, postCode);
  if (!seg) return null;

  const media = [];
  const carouselAt = seg.indexOf('"carousel_media":[');
  if (carouselAt >= 0) {
    // Carousel children live between carousel_media and the caption.
    let sub = seg.slice(carouselAt);
    const capAt = sub.indexOf('"caption":{');
    if (capAt > 0) sub = sub.slice(0, capAt);
    // Walk image/video blocks in order; a video block right after an image
    // block is the same child (image = its cover), so replace, not append.
    const blocks = [];
    for (const m of sub.matchAll(/"image_versions2":\{"candidates":\[\{"url":"([^"]+)"/g))
      blocks.push({ at: m.index, kind: "image", url: cleanMediaUrl(m[1]) });
    for (const m of sub.matchAll(/"video_versions":\[/g)) {
      const rest = sub.slice(m.index + m[0].length);
      const cut = rest.search(/"image_versions2"|"video_versions"/);
      blocks.push({ at: m.index, kind: "video", variants: videoVariants(cut > 0 ? rest.slice(0, cut) : rest) });
    }
    blocks.sort((a, b) => a.at - b.at);
    const seenNames = new Set();
    for (const b of blocks) {
      if (b.kind === "image") {
        const name = (b.url.split("/").pop() || "").split("?")[0];
        if (name && seenNames.has(name)) continue;
        if (name) seenNames.add(name);
        media.push({ type: "image", url: b.url });
      } else if (b.variants.length) {
        const thumb = media.length && media[media.length - 1].type === "image"
          ? media.pop().url : "";
        media.push({ type: "video", url: b.variants[0].url, variants: b.variants, thumbnail: thumb });
      }
    }
  } else {
    // Segment is already scoped to this post, so scan it directly for
    // video version entries instead of depending on the following key.
    const variants = seg.includes('"video_versions"') ? videoVariants(seg) : [];
    if (variants.length) {
      media.push({ type: "video", url: variants[0].url, variants, thumbnail: firstImageCandidate(seg) });
    } else {
      const img = firstImageCandidate(seg);
      if (img) media.push({ type: "image", url: img });
    }
  }
  if (!media.length) return null;

  const userM = seg.match(/"username":"([^"]+)"/);
  const nameM = seg.match(/"full_name":"([^"]*)"/);
  const picM = seg.match(/"profile_pic_url":"([^"]+)"/);
  const capM = seg.match(/"caption":\{"text":"((?:[^"\\]|\\.)*)"/);
  let caption = "";
  if (capM) {
    try { caption = JSON.parse(`"${capM[1]}"`); } catch (e) { caption = capM[1]; }
  }
  return {
    authorName: (nameM && nameM[1]) || (userM && userM[1]) || "Threads",
    authorHandle: userM ? userM[1] : "threads",
    authorAvatar: picM ? proxyMedia(origin, cleanMediaUrl(picM[1])) : "",
    text: caption,
    media: media.slice(0, 20).map((m) => m.type === "video"
      ? videoItem(origin, m.url, { variants: m.variants, thumbnail: m.thumbnail || "" })
      : imgItem(origin, m.url)),
  };
}

async function parseThreads(origin, rawUrl) {
  let url = rawUrl.replace(/threads\.net/i, "threads.com");
  // Share short links (/share/<code>) and /t/<code> redirect to the
  // canonical /@user/post/<code> URL.
  if (/threads\.com\/(share|t)\//i.test(url)) url = await resolveUrl(url);
  const postMatch = url.match(/threads\.com\/@([^/?#]+)\/post\/([A-Za-z0-9_-]+)/i)
    || url.match(/threads\.com\/(?:t|share)\/([A-Za-z0-9_-]+)/i);
  if (!postMatch) {
    throw new Error("这条 Threads 分享链接没能展开成帖子地址，可能已失效。链接本身已识别，可以复制原链接在 Threads 里打开。");
  }
  const handle = postMatch.length > 2 ? postMatch[1] : "";
  const postCode = postMatch.length > 2 ? postMatch[2] : postMatch[1];
  const canonical = handle
    ? `https://www.threads.com/@${handle}/post/${postCode}`
    : `https://www.threads.com/t/${postCode}`;

  // Threads serving is flaky per request: the same URL sometimes returns
  // the embedded post JSON (real media) and sometimes only og tags, where
  // og:image is the video COVER (with play overlay). Returning that cover
  // as an image download is exactly the "video downloads as a picture"
  // bug, so: fetch in parallel batches with several crawler UAs / hosts,
  // prefer embedded media containing a video, and never fall back to
  // og:image alone.
  const netCanonical = canonical.replace("www.threads.com", "www.threads.net");
  const en = { headers: { "Accept-Language": "en-US,en;q=0.9" } };
  const batches = [
    [[canonical, UA_GOOGLEBOT], [canonical, UA_BINGBOT], [netCanonical, UA_GOOGLEBOT], [canonical, UA_FB]],
    [[canonical, UA_GOOGLEBOT_FULL], [netCanonical, UA_BINGBOT], [canonical, UA_MOBILE], [canonical, UA_DESKTOP]],
    [[netCanonical, UA_GOOGLEBOT_FULL], [canonical, UA_GOOGLEBOT, en], [canonical + "?hl=en", UA_BINGBOT], [netCanonical, UA_FB]],
    [[canonical + "/", UA_GOOGLEBOT], [netCanonical + "?hl=en", UA_GOOGLEBOT_FULL], [canonical, UA_BINGBOT, en], [canonical, UA_GOOGLEBOT]],
    [[canonical, UA_GOOGLEBOT_FULL, en], [netCanonical, UA_BINGBOT, en], [canonical + "?xmt=AQG0", UA_GOOGLEBOT], [netCanonical, UA_MOBILE]],
  ];
  let imageOnlyEmbedded = null;
  let ogVideoFallback = null;
  let sawOgImage = false;

  for (let b = 0; b < batches.length; b++) {
    const pages = await Promise.all(batches[b].map(async ([u, ua, extra]) => {
      try {
        const { text } = await fetchText(u, { ua, ...(extra || {}) });
        return text || "";
      } catch (e) { return ""; }
    }));

    for (const html of pages) {
      if (!html) continue;
      const embedded = extractThreadsEmbedded(origin, html, postCode);
      if (embedded) {
        if (embedded.media.some((m) => m.type === "video")) {
          return { ...embedded, postId: postCode };
        }
        if (!imageOnlyEmbedded) imageOnlyEmbedded = embedded;
      }
      const ogVideo = cleanMediaUrl(ogMeta(html, "og:video") || ogMeta(html, "og:video:secure_url"));
      if (ogVideo && !ogVideoFallback) {
        ogVideoFallback = {
          authorName: handle || "Threads", authorHandle: handle || "threads",
          authorAvatar: "", text: ogMeta(html, "og:description") || ogMeta(html, "og:title") || "",
          postId: postCode,
          media: [videoItem(origin, ogVideo, { thumbnail: cleanMediaUrl(ogMeta(html, "og:image")) })],
        };
      }
      if (ogMeta(html, "og:image")) sawOgImage = true;
    }

    // A real video (embedded or og:video) wins immediately. An image-only
    // embedded result might be a genuine photo post OR a video post whose
    // video_versions were missing in that serving, so give it one more
    // batch to look for a video before trusting it.
    if (ogVideoFallback) return ogVideoFallback;
    if (imageOnlyEmbedded && b >= 1) return { ...imageOnlyEmbedded, postId: postCode };
  }
  if (imageOnlyEmbedded) return { ...imageOnlyEmbedded, postId: postCode };
  if (sawOgImage) {
    throw new Error("这次 Threads 只返回了封面图、没返回原文件，为避免把带播放符号的封面当成视频下错，请点「重新尝试」再解析一次。");
  }
  throw new Error("Threads 要求登录或没有返回这条帖子的媒体（帖子可能私密或已删除），暂时解析不了。链接本身已识别，可以复制原链接在 Threads 里打开。");
}

/* ---------------- X (passthrough, page normally does this itself) ---------------- */
async function parseTwitter(origin, rawUrl) {
  const idMatch = rawUrl.match(/status\/(\d+)/);
  if (!idMatch) throw new Error("没有从链接里找到推文编号。");
  const r = await fetch(`https://api.fxtwitter.com/status/${idMatch[1]}`, {
    headers: { "User-Agent": UA_DESKTOP },
  });
  const j = await r.json().catch(() => null);
  const tweet = j?.tweet;
  if (!tweet) throw new Error("推特解析失败，帖子可能已删除或账号私密。");
  const media = [];
  for (const p of tweet.media?.photos || []) media.push(imgItem(origin, p.url + "?name=orig"));
  for (const v of tweet.media?.videos || []) {
    const variants = (v.variants || [])
      .filter((x) => x.url && x.content_type === "video/mp4")
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))
      .map((x) => ({ url: x.url, bitrate: x.bitrate || 0, label: x.bitrate ? `${Math.round(x.bitrate / 1000)}kbps` : "默认画质" }));
    media.push(videoItem(origin, v.url, { variants, thumbnail: v.thumbnail_url || "" }));
  }
  if (!media.length) throw new Error("这条推文里没有图片或视频。");
  return {
    authorName: tweet.author?.name || "X",
    authorHandle: tweet.author?.screen_name || "x",
    authorAvatar: tweet.author?.avatar_url || "",
    text: tweet.text || "",
    postId: idMatch[1],
    media,
  };
}

function detectPlatform(url, given) {
  if (given && given !== "unknown") return given;
  if (/bilibili\.com|b23\.tv/i.test(url)) return "bilibili";
  if (/xiaohongshu\.com|xhslink\.com/i.test(url)) return "xiaohongshu";
  if (/douyin\.com|iesdouyin\.com/i.test(url)) return "douyin";
  if (/instagram\.com/i.test(url)) return "instagram";
  if (/threads\.(net|com)/i.test(url)) return "threads";
  if (/(twitter|x)\.com/i.test(url)) return "twitter";
  return given || "unknown";
}

/* ---------------- media proxy ---------------- */
const MEDIA_SUFFIXES = [
  ".bilivideo.com", ".bilivideo.cn", ".hdslb.com", ".akamaized.net",
  ".xhscdn.com", ".xiaohongshu.com", ".rednotecdn.com",
  ".douyinvod.com", ".douyinpic.com", ".douyinstatic.com", ".byteimg.com", ".bytecdn.cn", ".snssdk.com", ".amemv.com", ".ixigua.com",
  ".cdninstagram.com", ".fbcdn.net",
  ".twimg.com",
];
function refererFor(host) {
  if (host.endsWith(".bilivideo.com") || host.endsWith(".bilivideo.cn") || host.endsWith(".hdslb.com") || host.endsWith(".akamaized.net"))
    return "https://www.bilibili.com/";
  if (host.endsWith(".xhscdn.com") || host.endsWith(".xiaohongshu.com") || host.endsWith(".rednotecdn.com"))
    return "https://www.xiaohongshu.com/";
  if (/douyin|byteimg|snssdk|amemv|ixigua/.test(host)) return "https://www.douyin.com/";
  if (host.endsWith(".cdninstagram.com") || host.endsWith(".fbcdn.net"))
    return "https://www.instagram.com/";
  if (host.endsWith(".twimg.com")) return "https://x.com/";
  return "";
}

async function handleMedia(request, url) {
  const target = url.searchParams.get("u") || "";
  let parsed;
  try { parsed = new URL(target); } catch (e) { return fail("媒体地址无效。", 400); }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return fail("媒体地址无效。", 400);
  const host = parsed.hostname.toLowerCase();
  if (!MEDIA_SUFFIXES.some((s) => host === s.slice(1) || host.endsWith(s))) {
    return fail("这个媒体域名不在允许列表里。", 403);
  }
  const headers = {
    "User-Agent": UA_DESKTOP,
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  };
  const ref = refererFor(host);
  if (ref) headers.Referer = ref;
  const range = request.headers.get("Range");
  if (range) headers.Range = range;

  const upstream = await fetch(parsed.toString(), { headers, redirect: "follow" });
  if (!upstream.ok && upstream.status !== 206) {
    return fail(`媒体文件获取失败（HTTP ${upstream.status}），链接可能已过期，请重新解析。`, 502);
  }
  // Some CDNs (Douyin play endpoint for image posts) answer 200 with a
  // 0-byte body. Surface that as an honest error instead of an empty file.
  const upstreamLen = upstream.headers.get("Content-Length");
  if (upstreamLen !== null && parseInt(upstreamLen, 10) === 0) {
    try { await upstream.body?.cancel(); } catch (e) {}
    return fail("平台返回的文件是空的，请重新解析再试。", 502);
  }
  const out = new Headers(CORS);
  const ct = upstream.headers.get("Content-Type");
  if (ct) out.set("Content-Type", ct);
  for (const h of ["Content-Length", "Content-Range", "Accept-Ranges"]) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  const name = url.searchParams.get("name");
  if (name) {
    const safe = name.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120);
    out.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === "/api/usage" && request.method === "GET") {
      return handleUsageGet(request, env);
    }
    if (url.pathname === "/api/usage/report" && request.method === "POST") {
      return handleUsageReport(request, env);
    }
    if (url.pathname === "/api/usage/report-page" && request.method === "POST") {
      return handleUsageReportPage(request, env);
    }

    if (url.pathname === "/api/media" && request.method === "GET") {
      return handleMedia(request, url);
    }

    if ((url.pathname === "/api/parse" || url.pathname === "/") && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch (e) { return fail("请求格式不对。", 400); }
      const rawUrl = String(body.url || "").trim();
      if (!rawUrl) return fail("没有收到链接。", 400);
      const platform = detectPlatform(rawUrl, body.platform);
      const origin = url.origin;
      try {
        let result;
        switch (platform) {
          case "bilibili": result = await parseBilibili(origin, rawUrl); break;
          case "xiaohongshu": result = await parseXiaohongshu(origin, rawUrl); break;
          case "douyin": result = await parseDouyin(origin, rawUrl); break;
          case "instagram": result = await parseInstagram(origin, rawUrl); break;
          case "threads": result = await parseThreads(origin, rawUrl); break;
          case "twitter": result = await parseTwitter(origin, rawUrl); break;
          default: return fail("还不支持这个平台的链接。", 400);
        }
        return json(result);
      } catch (e) {
        return fail(e?.message || "解析失败，请稍后重试。");
      }
    }

    if (url.pathname === "/" && request.method === "GET") {
      return json({ ok: true, service: "media-downloader-backend", parse: "POST /api/parse" });
    }
    return fail("Not found", 404);
  },
};
