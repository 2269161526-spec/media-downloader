# 小红书国内小助手（腾讯云 SCF Web 函数）

小红书会把海外服务器拦到登录页，所以小红书解析单独放在腾讯云国内机房；
其他平台继续走原来的 Cloudflare 小助手，不受影响。

## 包里有什么

- `index.js` — 零依赖 Node 服务：`POST /api/parse`（只处理小红书链接）+
  `GET /api/media?u=&name=`（只代理 xhscdn/rednotecdn 媒体，带 Referer、
  Range、空文件拦截；封面绝不冒充原文件）。
- `scf_bootstrap` — SCF Web 函数启动文件（755 权限），用 Node 18 启动。
- `package.json` — 无依赖声明。
- `xhs-cn.zip` — 上面三个文件打包好的 zip，控制台直接上传这个。

## 控制台创建步骤（账号注册+实名后）

1. 打开云函数控制台 https://console.cloud.tencent.com/scf ，地域选
   **广州**（或上海，二选一，选定后别改）。
2. 新建 → **从头开始** → 函数类型 **Web 函数**，函数名称
   `media-downloader-xhs`，运行环境 **Nodejs 18.15**。
3. 提交方法选 **本地上传 zip 包**，上传 `xhs-cn.zip`
   （zip 根目录就是 `index.js`/`scf_bootstrap`，不要套一层文件夹）。
4. 高级配置：内存 **256MB**，执行超时 **60 秒**，
   启动命令保持默认（包里已有 `scf_bootstrap`，以包里的为准）。
5. 函数 URL 配置：启用**公网访问**，授权类型选 **开放**（免认证）。
   CORS 启用：Allow-Origin 填 `https://2269161526-spec.github.io`，
   Allow-Methods 填 `GET,POST,OPTIONS`，
   Allow-Headers 填 `Content-Type,Accept,Range`，
   Expose-Headers 填 `Content-Length,Content-Range,Content-Disposition,Content-Type`。
   （代码里也带了 CORS 头，双保险。）
6. 完成创建后，在函数详情 **函数 URL** 里复制公网地址，
   形如 `https://xxxx.scf.tencentcs.com`（以控制台显示为准）。
7. 打开下载页面右上角设置，把
   `https://xxxx.scf.tencentcs.com/api/parse`
   粘到「国内小助手地址（小红书专用）」，保存。
   之后小红书链接自动走国内小助手，其他平台不变。

## 费用护栏（创建后立刻设置）

- 新用户前三个月每月免费：Web 函数调用 100 万次、资源 100 万 GBs、
  外网出流量 2GB（注意：Web 函数响应流量不在免费额度内，
  下载图片走的流量按量计费，单价很低，但要设提醒）。
- 三个月后按量计费：调用约 0.0133 元/万次，资源约 0.00011108 元/GBs，
  个人用量每月通常几分钱到几毛钱。
- 在腾讯云「费用中心 → 预算管理」设月预算提醒（如 5 元）+ 余额预警。
- 函数配置里把**最大并发/实例数**压低（如 5），防止被刷爆额度。
- 不要开通预置并发（闲置也收费），不要绑自定义域名（免备案就靠默认地址）。

## 安全说明（如实）

- 函数 URL 是开放的，知道地址的人都能调用，会消耗你的额度。
  代码里做了两层轻防护：浏览器来源必须是下载页面域名
  （`ALLOWED_ORIGIN` 环境变量可改），且单 IP 限速
  （解析 30 次/分钟、媒体 180 次/分钟）。
- 来源检查挡不住非浏览器工具伪造，所以真正的护栏是上面的
  并发上限 + 预算提醒。不要把函数 URL 发到公开地方。
- 代码里没有任何密钥；不要往包里放账号密码。

## 已知限制

- SCF 单次响应体有约 6MB 上限：小红书图片没问题，
  较大的视频笔记可能下载失败，到时页面会如实报错。
- 只处理公开笔记；私密/已删除/需登录的笔记拿不到，不绕过登录。
