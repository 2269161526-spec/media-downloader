// 一键解析 · 多平台媒体保存 —— 解析后端 (Cloudflare Worker)
// POST /api/parse  {url, platform} -> {authorName, authorHandle, authorAvatar, text, postId, media:[...]}
// GET  /api/media?u=<encoded media url>&name=<filename> -> proxied file with CORS + Content-Disposition
// Only public pages / public endpoints are used. No cookies, no login bypass.

const UA_DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const UA_MOBILE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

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

async function resolveUrl(url) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: { "User-Agent": UA_MOBILE, "Accept-Language": "zh-CN,zh;q=0.9" },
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

/* ---------------- Bilibili ---------------- */
async function parseBilibili(origin, rawUrl) {
  let url = rawUrl;
  if (/b23\.tv|bili2233\.cn/i.test(url)) url = await resolveUrl(url);
  const bv = url.match(/BV[0-9A-Za-z]{10}/);
  const av = url.match(/\/video\/av(\d+)/i) || url.match(/[?&]aid=(\d+)/);
  if (!bv && !av) throw new Error("没有从链接里找到 B站视频编号（BV号），请粘贴完整的视频链接。");
  const idParam = bv ? `bvid=${bv[0]}` : `aid=${av[1]}`;
  const referer = `https://www.bilibili.com/video/${bv ? bv[0] : "av" + av[1]}`;

  const pageRes = await fetch(`https://api.bilibili.com/x/player/pagelist?${idParam}`, {
    headers: { "User-Agent": UA_DESKTOP, Referer: "https://www.bilibili.com/" },
  });
  const pageJson = await pageRes.json().catch(() => null);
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
  s = s.replace(/:undefined(?=[,}])/g, ":null");
  try {
    return JSON.parse(s);
  } catch (e) {
    return null;
  }
}

async function parseXiaohongshu(origin, rawUrl) {
  let url = rawUrl;
  if (/xhslink\.com/i.test(url)) url = await resolveUrl(url);
  const { res, text: html, finalUrl } = await fetchText(url, { ua: UA_MOBILE });
  const state = extractInitialState(html);
  const noteMap = state?.note?.noteDetailMap || {};
  let note = state?.noteData?.data?.noteData || null;
  if (!note) {
    for (const k of Object.keys(noteMap)) {
      if (noteMap[k]?.note) { note = noteMap[k].note; break; }
    }
  }
  if (!note) {
    // og fallback: at least the cover image
    const img = ogMeta(html, "og:image");
    const title = ogMeta(html, "og:title");
    if (img && !/login|登录/i.test(title) && !/fe-platform/.test(img) && !/\/login/.test(finalUrl)) {
      return {
        authorName: "小红书",
        authorHandle: "xiaohongshu",
        authorAvatar: "",
        text: title,
        postId: (finalUrl.match(/explore\/([0-9a-f]{24})/) || [])[1] || "",
        media: [imgItem(origin, img)],
      };
    }
    throw new Error(
      "小红书没有返回笔记内容，链接里的 xsec_token 可能已过期或需要登录。请在小红书 App 里重新复制分享链接再试。"
    );
  }
  const media = [];
  const video = note.video;
  const streams =
    video?.media?.stream?.h264 || video?.media?.stream?.h265 || video?.media?.stream?.av1 || [];
  if (streams.length) {
    const sorted = [...streams].sort((a, b) => (b.height || 0) - (a.height || 0));
    const variants = sorted
      .filter((s) => s.masterUrl || s.backupUrls?.[0])
      .map((s) => ({
        url: s.masterUrl || s.backupUrls[0],
        label: s.height ? `${s.height}P` : "默认画质",
        width: s.width || 0,
        height: s.height || 0,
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
    postId: note.noteId || "",
    media,
  };
}

/* ---------------- Douyin ---------------- */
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
    const play = item.video?.play_addr?.url_list?.[0];
    const cover = item.video?.cover?.url_list?.[0] || item.video?.origin_cover?.url_list?.[0] || "";
    if (play) {
      const noWm = play.replace("playwm", "play");
      media.push(
        videoItem(origin, noWm, {
          thumbnail: cover,
          width: item.video?.width || 0,
          height: item.video?.height || 0,
        })
      );
    }
    if (!media.length && Array.isArray(item.images)) {
      for (const im of item.images) {
        const u = im.url_list?.[im.url_list.length - 1] || im.url_list?.[0];
        if (u) media.push(imgItem(origin, u, { width: im.width || 0, height: im.height || 0 }));
      }
    }
  }
  if (!media.length) {
    const ogVideo = ogMeta(html, "og:video") || ogMeta(html, "og:video:url");
    const ogImage = ogMeta(html, "og:image");
    text = text || ogMeta(html, "og:title") || ogMeta(html, "og:description");
    if (ogVideo) media.push(videoItem(origin, ogVideo.replace("playwm", "play"), { thumbnail: ogImage }));
    else if (ogImage && isNote) media.push(imgItem(origin, ogImage));
  }
  if (!media.length) {
    throw new Error("抖音没有返回作品内容，可能触发了验证或作品已删除/私密，暂时解析不了。");
  }
  return { authorName, authorHandle: "douyin", authorAvatar: avatar, text, postId: id, media };
}

/* ---------------- Instagram ---------------- */
async function parseInstagram(origin, rawUrl) {
  const codeMatch = rawUrl.match(/instagram\.com\/(?:[^/]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
  if (!codeMatch) throw new Error("没有从链接里找到 IG 帖子编号，请粘贴帖子/Reels 的完整链接。");
  const code = codeMatch[1];

  // 1) embed page (works for some public posts without login)
  const { text: html } = await fetchText(
    `https://www.instagram.com/p/${code}/embed/captioned/`,
    { ua: UA_DESKTOP, referer: "https://www.instagram.com/" }
  );
  const media = [];
  const seen = new Set();
  const pushVideo = (u, thumb) => {
    const clean = decodeHtml(u);
    if (clean && !seen.has(clean)) { seen.add(clean); media.push(videoItem(origin, clean, { thumbnail: thumb || "" })); }
  };
  const pushImage = (u) => {
    const clean = decodeHtml(u);
    if (clean && !seen.has(clean)) { seen.add(clean); media.push(imgItem(origin, clean)); }
  };

  for (const m of html.matchAll(/"video_url":"([^"]+)"/g)) pushVideo(m[1]);
  const ogVideo = ogMeta(html, "og:video") || ogMeta(html, "og:video:secure_url");
  if (ogVideo) pushVideo(ogVideo, ogMeta(html, "og:image"));
  if (!media.length) {
    for (const m of html.matchAll(/"display_url":"([^"]+)"/g)) pushImage(m[1]);
  }
  if (!media.length) {
    const ogImage = ogMeta(html, "og:image");
    if (ogImage) pushImage(ogImage);
  }

  let authorName = "Instagram";
  let text = ogMeta(html, "og:title") || "";
  const userMatch = html.match(/"username":"([^"]+)"/);
  if (userMatch) authorName = userMatch[1];

  if (!media.length) {
    throw new Error("IG 要求登录后才能查看这条帖子，公开页面拿不到媒体，暂时解析不了。私密账号和快拍也下不了。");
  }
  return {
    authorName,
    authorHandle: authorName,
    authorAvatar: "",
    text,
    postId: code,
    media: media.slice(0, 20),
  };
}

/* ---------------- Threads ---------------- */
async function parseThreads(origin, rawUrl) {
  let url = rawUrl.replace("threads.net", "threads.com");
  if (/threads\.com\/t\//.test(url)) url = await resolveUrl(url);
  const codeMatch = url.match(/\/post\/([A-Za-z0-9_-]+)/);
  const userMatch = url.match(/@([^/]+)\/post\//);
  const { text: html } = await fetchText(url, { ua: UA_DESKTOP });

  const media = [];
  const seen = new Set();
  // video_versions / image_versions2 inside embedded JSON
  for (const m of html.matchAll(/"video_versions":\[\{"type":\d+,"url":"([^"]+)"/g)) {
    const u = decodeHtml(m[1]);
    if (!seen.has(u)) { seen.add(u); media.push(videoItem(origin, u)); }
  }
  if (!media.length) {
    const ogVideo = ogMeta(html, "og:video") || ogMeta(html, "og:video:secure_url");
    if (ogVideo) media.push(videoItem(origin, ogVideo, { thumbnail: ogMeta(html, "og:image") }));
  }
  if (!media.length) {
    for (const m of html.matchAll(/"image_versions2":\{"candidates":\[\{"url":"([^"]+)"/g)) {
      const u = decodeHtml(m[1]);
      if (!seen.has(u)) { seen.add(u); media.push(imgItem(origin, u)); }
    }
  }
  if (!media.length) {
    const ogImage = ogMeta(html, "og:image");
    if (ogImage) media.push(imgItem(origin, ogImage));
  }
  if (!media.length) {
    throw new Error("Threads 没有返回这条帖子的媒体，可能需要登录或帖子已删除，暂时解析不了。");
  }
  return {
    authorName: userMatch ? userMatch[1] : "Threads",
    authorHandle: userMatch ? userMatch[1] : "threads",
    authorAvatar: "",
    text: ogMeta(html, "og:title") || ogMeta(html, "og:description") || "",
    postId: codeMatch ? codeMatch[1] : "",
    media: media.slice(0, 20),
  };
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
  ".douyinvod.com", ".douyinpic.com", ".byteimg.com", ".bytecdn.cn", ".snssdk.com", ".amemv.com", ".ixigua.com",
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
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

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
