# 一键解析 · 多平台媒体保存

在线使用：https://miaomiao1102.github.io/media-downloader/

粘贴推特（X）、IG、抖音、B站、小红书、Threads 的帖子链接，解析出图片和视频并下载到手机。

- `index.html`：网页本体（单文件），用手机 Chrome 打开后可添加到主屏幕当快捷方式。
- `worker.js`：Cloudflare Worker 解析后端源码（`POST /api/parse`、`GET /api/media`），已部署在
  `https://media-downloader.miaomiao-media.workers.dev`，网页默认已填好这个后端地址。
- 国内小助手（小红书 / 抖音 / B站）已内置在网页里，打开即可用，无需填写任何地址。

说明：只解析公开帖子；私密账号、已删除帖子、IG 快拍下不了。部分平台（抖音 / IG / Threads）
会要求登录或签名，解析失败时页面会如实提示。
