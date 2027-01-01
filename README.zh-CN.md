# sugi

[![X](https://img.shields.io/badge/X-%40suzukaze__haduki-000000?logo=x&logoColor=white)](https://x.com/suzukaze_haduki) [![GitHub Sponsors](https://img.shields.io/badge/GitHub%20Sponsors-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/houko)

[English](README.md)

sugi 是一个匿名图床，图片和短视频都能传，整个跑在 Cloudflare 上：一个 Worker，一个存文件的 R2 bucket，一个存打包链接的 D1 数据库。传图片不用注册（短视频默认要登录），拖进来就能拿到直链，新上传默认保存30天，也可以永久保存或更早自动删除。自带中英双语网站、HTTP API、命令行工具和 MCP 服务，还有一只什么都往腮帮子里屯的仓鼠。

作者自己运营的实例是 <https://sugi.moe>。这个仓库用来部署你自己的：你的名字、你的域名、你的规则。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/yldm-tech/sugi)

<p align="center"><img src="https://files.sugi.moe/sc4jieke.png" alt="sugi 首页（桌面浏览器）" width="640"> <img src="https://files.sugi.moe/qxqn7oux.png" alt="sugi 首页（手机）" width="180"></p>

## 功能

- 图片和短视频：PNG、JPEG、WebP、GIF、AVIF、MP4、WebM，单个文件最大 200 MB。类型只看文件内容，不看文件名和 Content-Type；其他格式（SVG、HTML、PDF、压缩包等）一律拒绝。视频默认需要登录才能上传（`VIDEO_UPLOADS`），因为 Cloudflare 的 CSAM 扫描工具只检测图片。
- 拖放、选择文件、粘贴，或者贴一个链接让服务器去搬。超过 90 MB 的文件自动分片上传（R2 multipart），不会撞上 Cloudflare 的请求体上限。
- 默认30天或临时/永久链接（1 小时、12 小时、3 天、永久），随机 id（`k3x9qa2m`）或可爱 id（`snow-sesame-19`），每个文件有分享页，可以复制成 Markdown、HTML、BBCode，多个文件可以打包成一个链接。
- 「我的文件」把上传记录和删除凭证存在浏览器里，不需要账号。网页上传时默认在浏览器里抹掉照片的位置信息（EXIF、XMP）。
- 可选的账号功能（`FEATURE_ACCOUNTS`）：用邮件链接、GitHub、Google 或通行密钥登录；登录状态下的上传会记在账号下，「我的文件」跨设备同步，个人 API 令牌可以给命令行和 MCP 用。
- 不保存 IP 地址。每次上传只记下上传者 IP 的 HMAC（用服务器端密钥算），够用来清除某个滥用来源的全部上传，别的什么都做不了。
- 按 IP 限流，严格的安全响应头（基于 nonce 的 CSP、`nosniff`、文件从独立的 origin 提供并带自己的 CSP），没有第三方脚本、字体或统计。
- `curl -F file=@cat.png https://<你的域名>/api/upload` 直接返回链接；命令行工具 `sugi` 和 MCP 服务（`/mcp`）让终端和 AI 助手也能传，本地文件可以通过一次性上传链接传上来。
- 给运营者的管理功能（HTTP 和 MCP 都能用）：下架后留下返回 451 的墓碑、内容和来源屏蔽、审计日志。

## 部署

### 一键部署

点上面的 **Deploy to Cloudflare**。Cloudflare 会把这个仓库复制到你的 GitHub 或 GitLab 账号（之后往里推送会通过 Workers Builds 自动部署），创建 R2 bucket 和 D1 数据库（名字可以改），让你填下面两个 secret，然后部署 Worker。部署完就能在 `*.workers.dev` 地址上用，数据库表在第一次请求时由 Worker 自己建好。

| Secret           | 填什么                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `IP_HASH_SECRET` | 一个足够长的随机值，例如 `openssl rand -hex 32`。用来算上传者 IP 的 HMAC，也用来签分片上传会话。没设置时上传返回 503，首页也会提示。 |
| `ADMIN_TOKEN`    | 另一个随机值。用来删除任意文件、按来源清除（见[处理违规内容](#处理违规内容)）。                                                      |

把链接发出去之前，至少设置 `SITE_NAME`、`OPERATOR_NAME`、`CONTACT_EMAIL`（见[配置](#配置)），并读一遍自己站点的使用条款和隐私政策：它们描述的是**你的**服务，由你负责。

### 从源码部署

```sh
git clone https://github.com/<你>/sugi && cd sugi
npm install
npx wrangler login
npm run deploy                      # 第一次会自动创建 bucket 和数据库
npx wrangler secret put IP_HASH_SECRET
npx wrangler secret put ADMIN_TOKEN
```

不想叫 `my-sugi` 的话，先改 `wrangler.jsonc` 里的 `"name"`。

### 用自己的域名

把网站和文件域名放在同一个 Cloudflare zone 里（例如 `example.org`、`files.example.org`、`tmp.example.org`），用**路由**（routes）挂 Worker，**不要用自定义域名**（Custom Domains）：给三个名字各加一条代理的 DNS 记录（`AAAA 100::` 就够，所有请求都由 Worker 回答），然后在 `wrangler.jsonc` 里写

```jsonc
"routes": [
  { "pattern": "example.org/*", "zone_name": "example.org" },
  { "pattern": "files.example.org/*", "zone_name": "example.org" },
  { "pattern": "tmp.example.org/*", "zone_name": "example.org" }
]
```

并设置 `MAIN_ORIGIN`、`FILES_ORIGIN`、`TMP_ORIGIN`。这样三个名字都用 zone 的 Universal SSL 证书（`example.org`、`*.example.org`）。自定义域名会给每个主机名单独发一张证书；浏览器会把 HTTP/2 连接复用给证书覆盖到的其他主机名，而 Cloudflare 对落在另一张证书上的主机名直接回一个空的 403，结果是 files 域名上的图片在 Chrome 里时不时打不开。`scripts/smoke.sh` 专门检查这一点。

## 配置

一个实例的身份都在 [`wrangler.jsonc`](wrangler.jsonc) 的 `vars` 里。留空时用默认值，在裸的 `*.workers.dev` 地址上也能工作。

| 变量                                     | 默认                           | 含义                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SITE_NAME`                              | 主机名                         | 显示在标题、logo（`pics.example` 显示成 `pics♥example`）、Open Graph 和法律页面里。                                                                                                                                                                                                                                                                                                                                                                   |
| `MAIN_ORIGIN`                            | 请求自己的 origin              | 网站和接口的公开地址，例如 `https://pics.example.org`。                                                                                                                                                                                                                                                                                                                                                                                               |
| `FILES_ORIGIN`、`TMP_ORIGIN`             | `<主站>/_files`、`<主站>/_tmp` | 永久和临时文件的地址。有自己的域名时，建议用单独的主机名（`https://files.example.org`、`https://tmp.example.org`）并用路由挂上（见「用自己的域名」），这样用户上传的文件永远不会和网站同源。                                                                                                                                                                                                                                                          |
| `ADMIN_ORIGIN`                           | `<主站>/_admin`                | 管理后台的地址（见「管理后台」）。有自己的域名时，建议给它单独的主机名（`https://admin.example.org`），像文件域名一样用路由挂上，这样它的 cookie 永远不会发到公开网站。和主站相同的主机名会被忽略。                                                                                                                                                                                                                                                   |
| `OPERATOR_NAME`                          | 无                             | 运营这个站点的个人或公司，写在使用条款和隐私政策里。                                                                                                                                                                                                                                                                                                                                                                                                  |
| `CONTACT_EMAIL`、`ABUSE_EMAIL`           | 无                             | 一般和隐私问题的联系邮箱，以及举报邮箱（不填时用联系邮箱）。都不填时页面会请访客联系运营者。                                                                                                                                                                                                                                                                                                                                                          |
| `CSAM_SCANNING`                          | `0`                            | 只有在 zone 上开启了 Cloudflare 的 [CSAM Scanning Tool](https://developers.cloudflare.com/cache/reference/csam-scanning/)、并且文件经缓存提供（`CACHE_ORIGIN`）之后才设成 `1`，FAQ 和隐私政策只在打开时提到它。                                                                                                                                                                                                                                       |
| `EMAIL_ROUTING`                          | `0`                            | 联系邮箱经 Cloudflare Email Routing 转发时设成 `1`，隐私政策会把它列为处理方。                                                                                                                                                                                                                                                                                                                                                                        |
| `WAF_RATE_LIMIT`                         | `0`                            | zone 上加好了[限流](#限流)里的 WAF 规则后设成 `1`，开发者页面会说明这条规则。                                                                                                                                                                                                                                                                                                                                                                         |
| `STORAGE_LOCATION`                       | 无                             | bucket 的位置提示或司法辖区（`apac`、`weur`、`eu` 等），写进隐私政策。                                                                                                                                                                                                                                                                                                                                                                                |
| `MAIL_FROM`、`RESEND_REGION`             | 无                             | 账号功能用：登录邮件的发件人（例如 `pics <login@example.org>`，域名要在邮件服务商那里验证过），以及写进隐私政策的 Resend 区域。登录邮件通过 Resend（secret `RESEND_API_KEY`）或名为 `EMAIL` 的 `send_email` 绑定发送。                                                                                                                                                                                                                                |
| `CACHE_ORIGIN`、`ZONE_ID`                | 无                             | 让文件经 zone 缓存提供：bucket 上的 [R2 自定义域](https://developers.cloudflare.com/r2/buckets/public-buckets/#custom-domains)（例如 `https://r2.example.org`）和 zone id。删除文件时会顺带清缓存，需要 secret `CF_PURGE_TOKEN`（只有该 zone 的 Zone → Cache Purge 权限的 API token）。                                                                                                                                                               |
| `VIDEO_UPLOADS`                          | `account`                      | 谁能上传视频。`account`：登录的会话或 API 令牌，以及 `TRUSTED_TOKEN`、`ADMIN_TOKEN`（没开账号功能时只有这两个），因为 Cloudflare 的 CSAM 扫描工具只检测图片、不检测视频。`anyone`：匿名访客也能传。图片不受限制。                                                                                                                                                                                                                                     |
| `MAINLAND_CHINA_FAQ`                     | `0`                            | 设为 `1` 时 FAQ 会多一条中国大陆访问的说明：网站运行在 Cloudflare 的全球网络上，没有 ICP 备案，也没有用 Cloudflare 的中国网络，所以大陆访问的速度不固定、不作保证。只在这些对你的部署属实时打开。                                                                                                                                                                                                                                                     |
| `NOINDEX`                                | `0`                            | 设为 `1` 时完全不让搜索引擎收录：robots.txt 全部禁止，所有响应带 `X-Robots-Tag: noindex`。用于 staging 和私用实例。                                                                                                                                                                                                                                                                                                                                   |
| （绑定）`BACKUP`                         | 无                             | 可选的第二个 R2 bucket：在 `r2_buckets` 里加一个绑定名为 `BACKUP` 的条目，cron 就会把永久文件分批复制过去（临时文件不备份）。已删除文件的副本保留 7 天，下架的文件立即从备份删除；管理员 MCP 工具 `backup_status`、`restore_from_backup` 用来查看和恢复。隐私政策会相应写明备份。                                                                                                                                                                     |
| `FEATURE_CLI`                            | `1`                            | 命令行工具（`/install.sh`）和 MCP 服务（`/mcp`）。                                                                                                                                                                                                                                                                                                                                                                                                    |
| `FEATURE_ACCOUNTS`                       | `0`                            | 可选的账号功能，`ACCOUNT_FEATURES` 列出打开哪些部分。                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ACCOUNT_FEATURES`                       | `email`                        | `FEATURE_ACCOUNTS` 为 `1` 时启用的部分，逗号分隔：`email`（邮件链接登录，需要 `MAIL_FROM` 以及 `RESEND_API_KEY` 或 `send_email` 绑定）、`github` 和 `google`（OAuth，secrets 为 `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`、`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`，回调地址 `https://<域名>/auth/github/callback` 或 `/auth/google/callback`）、`passkey`（通行密钥）、`sync`（我的文件跨设备同步）、`tokens`（给命令行和脚本用的个人 API 令牌）。 |
| `DONATE_ALIPAY_QR`、`DONATE_ALIPAY_LINK` | none                           | 设置了付款方式后才会出现投喂页和导航入口：支付宝收款码的图片地址（传到你自己的实例上）和/或它背后的 qr.alipay.com 链接（手机上显示「在支付宝中打开」按钮）。页面上是收款码和几个俏皮的建议金额，不放任何成本或用量数字。`DONATE_THANKS` 是逗号分隔的致谢名单，为空时不显示。                                                                                                                                                                          |

可选的 secret：`UPLOAD_TOKEN` 设置后，只有带 `Authorization: Bearer <UPLOAD_TOKEN>` 的请求才能上传（适合私用实例）；`TRUSTED_TOKEN` 能过这道闸门并且不受限流（给自己和自动化用）；`CF_PURGE_TOKEN` 见上；`RESEND_API_KEY` 用来发登录邮件；`E2E_INBOX` 是你域名上一个不易猜的地址，用 Email Routing 交给 Worker，Worker 会把发到这个地址的邮件保留一小时，让自动化测试能走完邮件登录（管理员通过 `/admin/e2e-inbox` 读取）；`SENTRY_DSN` 用来上报服务器错误（见[额度和监控](#额度和监控)）。

改了 `wrangler.jsonc` 后跑 `npm run types` 再部署。bucket、数据库、限流器，以及每 10 分钟删除过期文件并把存储控制在5GB以内的 Cron Trigger 都在里面声明。临时文件一到期就返回 404；想再加一道保险，可以给 bucket 加 R2 生命周期规则：`npx wrangler r2 bucket lifecycle add <bucket> expire-tmp t/ --expire-days 31`。

### 限流

Worker 通过 [Rate Limiting 绑定](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)限制每个 IP 每 60 秒 10 次上传（打包链接另算 10 次），登录的账号按账号计、每 60 秒 60 次（`ACCOUNT_LIMITER`）。这个绑定按 Cloudflare 节点计数、最终一致，短时间连续请求会多放过很多次才开始拦（我们实测连续上传到第 85 次左右才出现第一个 429）。对外开放的实例如果用了自己的域名，建议再加一条 WAF 速率规则（免费计划：按路径匹配，周期 10 秒）：

- 表达式 `http.request.uri.path in {"/upload" "/api/upload" "/api/uploads"}`，按 IP 计数，每 10 秒 5 次，超出后 Block 10 秒。
- 用了 `TRUSTED_TOKEN` 的话，在它之前加一条自定义规则：路径相同且 `any(http.request.headers["authorization"][*] == "Bearer <TRUSTED_TOKEN>")` 时跳过 `http_ratelimit` 阶段。WAF 没法校验令牌，所以令牌的值会写在规则里，轮换时两处要一起改。

- 开了账号功能的话，在这条跳过规则后面加上 `or any(starts_with(http.request.headers["authorization"][*], "Bearer sugi_")) or http.cookie contains "sugi_session="`，让登录用户的上传也跳过。伪造 cookie 或令牌前缀只能绕过边缘这一层粗限流：会话无效时 Worker 仍按 IP 限制，不认识的令牌直接 401。

然后把 `WAF_RATE_LIMIT` 设成 `1`。网页会从页面配置里读到适用于当前访客的限额，自己给上传队列控速；碰到 429 就放回队列倒计时、自动重试（只有每日额度用完才算失败）。命令行没有令牌时会自己控速，并遵守 `Retry-After`。

### 处理违规内容

```sh
admin() { printf 'header = "Authorization: Bearer %s"\n' "$ADMIN_TOKEN" | curl -sS -K - "$@"; }
admin https://<域名>/admin/info/f/k3x9qa2m                  # 元数据，包括来源 HMAC（临时文件是 t/<id>）
admin -X DELETE https://<域名>/api/files/k3x9qa2m
admin -X DELETE https://<域名>/api/albums/<id>
admin -H 'content-type: application/json' -d '{"source":"<hmac>","dry_run":true}' https://<域名>/admin/purge-by-source
```

按来源清除会删掉同一 IP 上传的所有文件和打包链接。只有 IP 时：`printf %s "$IP" | openssl dgst -sha256 -hmac "$IP_HASH_SECRET" -r`。

管理员删除就是下架：对象换成空的墓碑，链接从此返回 451（Unavailable For Legal Reasons），id 不再分配，出过图的地址都清缓存，并在 D1 的审计日志里留下记录。可以加 `?reason=...` 写明原因，加 `?block_content=1` 阻止同样的字节（20 MB 以内的文件）再次上传。

### 管理后台

同样的管理功能也能在浏览器里用：打开 `ADMIN_ORIGIN`（默认是网站上的 `/_admin`），用 `ADMIN_TOKEN` 或角色为 `admin` 的个人 API 令牌登录。包括：概览（总量、30 天趋势、存储构成、最新上传）；全部文件（可筛选，预览默认模糊，可批量下架）；相册；用户（登录方式、会话、API 令牌及其角色、文件，可以强制下线、撤销或提升令牌、下架账号的全部内容）；举报（带模糊预览，CSAM 举报一律不预览）；同一来源的全部上传；封禁；可筛选的审计日志；状态页（健康检查、后台任务、设置、后台会话）；备份。顶部一个搜索框能搜链接、id、文件名、邮箱、来源哈希和 SHA-256。文件列表来自 D1 里的文件索引（`file_index`）：上传和删除时同步更新，每 10 分钟的 cron 再拿存储桶逐页对账，索引建立前的旧文件也是这样补进来的。会话 12 小时有效，存在只发给后台的 HttpOnly、SameSite=Strict cookie 里；登录所用的令牌一旦轮换或失去 admin 角色，会话立即失效。页面不带任何脚本，所有写操作只接受来自后台自身的请求，每个操作都和 MCP 工具记在同一份审计日志里。

同样的管理功能也能通过 MCP 用：带 `Authorization: Bearer <ADMIN_TOKEN>` 连接 `https://<域名>/mcp`，会多出 `inspect`、`takedown`（可加 `block_content`，打包链接可加 `include_files`）、`list_by_source`、`takedown_by_source`（默认只预演）、`block_source` / `unblock_source`、`unblock_content`、`list_blocks`、`takedown_log`、`list_reports`、`resolve_report`。处理举报的顺序：`inspect` 查链接，`takedown` 下架，`list_by_source` 看同一上传者还传了什么，必要时 `takedown_by_source` 或 `block_source`。管理员令牌也不受限流；用了 WAF 规则的话，把它和 `TRUSTED_TOKEN` 一起写进跳过规则。

访客可以用文件页和打包链接页最下面的「举报」表单举报（或者 `POST /api/reports`，JSON `{"target", "reason", "details", "contact"}`，原因可选 `csam`、`illegal`、`copyright`、`privacy`、`spam`、`other`）。举报存在 D1 里，每个来源每小时最多 5 条、每天 20 条，全站每天 300 条，举报本身不会删除任何东西。配置了 `ABUSE_EMAIL`（或 `CONTACT_EMAIL`）和发信之后，新举报会汇总发到那个邮箱，最多一小时一封（涉及 CSAM 时标题带 URGENT）。`list_reports` 列出举报；`resolve_report` 用 `action: "takedown"` 时和 `takedown` 一样下架，并把同一链接上所有未处理的举报一起结掉，`action: "dismiss"` 保留内容并记进审计日志。举报人的来源 HMAC 7 天后抹掉，处理完的举报一年后删除。

### 额度和监控

- 每日上传额度（按 UTC 日、单位字节，`0` 表示不限）：`QUOTA_ANON_BYTES_PER_DAY`（没登录时每个来源，默认 1 GB）、`QUOTA_ACCOUNT_BYTES_PER_DAY`（每个账号，5 GB）、`QUOTA_GLOBAL_BYTES_PER_DAY`（全站，50 GB，超过后只接受可信令牌和管理员上传）。超出个人额度返回 429，超出全站额度返回 507。
- `GET /healthz` 在数据库和 bucket 都正常时返回 200，否则 503，可以接到在线监控上。
- 设置 secret `OPS_EMAIL`（并配置好发信，见 `MAIL_FROM`）后，每天 UTC 零点刚过会收到日报（上传数和字节数、额度拒绝、服务器错误、下架、举报、登录邮件、存储量），以及告警邮件（每种最多 6 小时一封）：`ALERT_5XX_PER_HOUR`（一小时内的服务器错误数，默认 20）、`ALERT_DAILY_UPLOAD_BYTES`（一天的上传字节数，0 表示关闭），以及达到全站每日上限。
- 把 secret `SENTRY_DSN` 设为一个 [Sentry](https://sentry.io) 项目的 DSN（`npx wrangler secret put SENTRY_DSN`）后，服务器错误会上报到那里：失败的请求、MCP 工具、定时任务和收信，同一种错误每个 isolate 最多 5 分钟一次。不设就什么都不发；DSN 格式不对时只记一条日志，上报保持关闭。`SENTRY_ENVIRONMENT`（变量或 secret，默认 `production`）是环境名。报告里只有错误的类型、路由模板和调用栈，没有错误信息的原文、文件名、链接、来源、IP 或令牌，网页也不加载 Sentry 的代码。设了 DSN 后隐私政策会写明 Sentry。

## 安全检查清单

对外开放之前：

- `IP_HASH_SECRET` 和 `ADMIN_TOKEN` 用足够长的随机值，不要放进仓库（用 `wrangler secret put` 或控制台设置）。
- 用自己的域名，并给 `FILES_ORIGIN` 和 `TMP_ORIGIN` 单独的主机名，让用户上传的文件永远不和网站及其 cookie 同源。
- 加上[限流](#限流)里的 WAF 规则；Worker 自带的限流器在突发请求下比较宽松。
- 让文件经缓存提供（`CACHE_ORIGIN`、`ZONE_ID`、`CF_PURGE_TOKEN`），在 zone 上开启 Cloudflare 的 CSAM Scanning Tool，再设 `CSAM_SCANNING=1`。
- 设置 `OPERATOR_NAME`、`CONTACT_EMAIL`、`ABUSE_EMAIL`，确认发到这些地址的邮件你收得到，并把生成的使用条款和隐私政策当作你自己的法律文本读一遍。
- 保持 Workers Logs 关闭（模板默认关闭），除非你相应修改了隐私政策。
- 留意举报，用好[处理违规内容](#处理违规内容)里的工具；必须永远挡住的内容，下架时加上 `block_content`。

## 使用

### HTTP API

```sh
curl -F "file=@cat.png" https://<域名>/api/upload                    # 默认保存30天
curl -F "file=@cat.png" -F "expire=perm" https://<域名>/api/upload  # 永久保存
curl -F "file=@cat.png" -F "expire=1h" https://<域名>/api/upload     # 临时：1h / 12h / 72h / 30d
curl -F "url=https://example.com/a.png" https://<域名>/api/upload    # 从链接搬运
curl -T cat.png "https://<域名>/api/upload?expire=12h&style=cute"    # PUT 原始文件，选项放查询参数
curl -H 'Accept: application/json' -F "file=@cat.png" https://<域名>/api/upload
curl -X DELETE -H "Sugi-Token: d_…" https://<域名>/api/files/<id>
```

带 `Accept: application/json` 时返回 `{"id", "url", "page", "size", "type", "name", "expires_at", "delete_token"}`。每个实例的开发者页面（`/dev`）都有完整的接口说明：分片上传、文件信息、打包链接、错误码和限流。旧的内容寻址接口 `POST /upload`（只收图片，最大 20 MB，链接形如 `/<16 位十六进制>.png`）为老客户端保留。

### 命令行和 MCP

```sh
curl -fsSL https://<域名>/install.sh | sh     # 校验 SHA-256 后装到 ~/.local/bin/sugi
sugi up cat.png dog.gif                       # 每个文件一行链接，自动复制
sugi up -e 1h --cute secret.jpg
sugi album "猫猫合集" *.png
sugi ls ; sugi rm <id>
sugi up big.mp4 ; sugi abort big.mp4          # 接着传中断的大文件，或者放弃它
```

命令行工具只依赖 bash 和 curl，默认连到安装它的那个实例。MCP 服务在 `https://<域名>/mcp`（Streamable HTTP，无状态），工具有 `upload_file`、`upload_url`、`create_album`、`get_file`、`delete_file`，例如 `claude mcp add --transport http sugi https://<域名>/mcp`。

### 上传工具

每个实例的 `/dev#tools` 都有这些工具的设置说明，地址已经填好。它们发的都是同一个请求：向 `https://<域名>/api/upload` 用 multipart 发送字段 `file`，请求头 `Accept: application/json`，从返回的 `url` 取链接。要传视频，或者让上传记在账号下，再加 `Authorization: Bearer sugi_…`（个人 API 令牌）。

- **ShareX**：导入 `https://<域名>/integrations/sharex.sxcu`（下载后双击）。
- **PicGo / PicList**：装插件 `web-uploader`，API 地址 `https://<域名>/api/upload`，POST 参数名 `file`，JSON 路径 `url`，自定义请求头 `{"Accept":"application/json"}`。
- **Typora**：偏好设置 → 图像 → 上传服务 → Custom Command，填 `~/.local/bin/sugi up --plain --no-copy`（`--plain` 每行只输出一个链接），或者用 PicGo.app。
- **uPic**：添加「自定义」图床，填同一个 API 地址，POST，文件字段 `file`，请求头 `Accept: application/json`，URL 路径 `["url"]`。
- **Obsidian**：装社区插件 Image auto upload，配合上面设置好的 PicGo 或 PicList。
## 开发

```sh
npm install
npm run dev            # wrangler dev，http://localhost:8787
npm test               # 先打包浏览器脚本，再在 workerd 里跑 vitest
npm run typecheck      # Worker 和浏览器脚本
npm run check          # Biome 检查和格式检查（npm run format 自动格式化）
npm run check:layout   # 对运行中的 npm run dev，在 360 到 1280 px 下检查每个页面（需要 Playwright 的 Chromium）
```

`npm run dev` 需要把本地值写进 `.dev.vars`（参考 [`.dev.vars.example`](.dev.vars.example)），再加上 `MAIN_ORIGIN=http://localhost:8787`、`FILES_ORIGIN=http://localhost:8787/_files`、`TMP_ORIGIN=http://localhost:8787/_tmp`。`scripts/e2e.sh <地址>` 和 `scripts/cli-e2e.sh <地址>` 用合成文件对运行中的实例做端到端检查，最后删掉自己创建的所有东西。每个 PR 上 CI 都会跑 lint、typecheck、测试、构建和布局检查。

目录：`src/` 是 Worker（路由在 `index.ts`；文件相关在 `files.ts`、`upload.ts`、`serve.ts`、`chunked.ts`、`links.ts`；管理功能在 `moderation.ts`；账号在 `auth/`；页面在 `site/`），`client/` 是浏览器脚本和样式（esbuild 打包），`public/static/` 放字体、图标、Open Graph 图和命令行工具，`migrations/` 是 D1 表结构，`test/` 是测试。字体是自托管的子集；改了用装饰字体的文字后跑 `npm run fonts`，改了 Open Graph 文案后跑 `node scripts/build-og.mjs`。

提 PR 前请看 [CONTRIBUTING.md](CONTRIBUTING.md)，报告安全问题请看 [SECURITY.md](SECURITY.md)。sugi.moe 自己的运维记录在 [docs/operations.md](docs/operations.md)。

## 许可

[MIT](LICENSE) © YLDM Co., Ltd。内置字体 ZCOOL KuaiLe 和 Fredoka 使用 SIL Open Font License（`public/static/fonts/OFL-*.txt`）。你的部署默认使用你自己的名字和通用的 Open Graph 图；请不要把它当成 sugi.moe 来介绍。
