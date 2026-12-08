## v5.2.13 (2026-12-08) — 按飞牛开发文档加固文件路径校验

对照官方 FAQ《有文件读写接口时要注意什么》逐条复核 v5.2.12 的 `localPathAllowed()`：

| 官方要求 | 5.2.12 | 5.2.13 |
|---|---|---|
| 不能仅用 `startsWith('/vol')` 判断 | 根列表里含裸 `/vol`（`/vol/anything` 会被放行） | **移除裸 `/vol`**，只认 `/vol1~/vol20` 与数据目录 |
| 目录前缀伪装（`/vol1/share-other`） | 按 `base + '/'` 边界比对，已安全 | 保留边界比对，并加注释说明 |
| 编码绕过（`%2e%2e%2f`） | 未解码故自然失败 | **显式拒绝**解码后含 `..` 的百分号路径与 NUL |
| 符号链接绕过 | `realpathSync` 解析后比对，已安全 | 增加 `lstat`：解析结果若仍是符号链接直接拒绝 |
| 路径穿越 `..` | 已拒绝 | 保留 + 拒绝控制字符 |

### 顺带（商店文档「原生应用启动失败时如何向用户说明原因」）
- `cmd/main` 启动前自检端口占用：命中则往 `TRIM_TEMP_LOGFILE` 写
  「启动失败：端口 34500 已被其他程序占用，请在设置中更换服务端口后重试。」并以非零退出。

### 复核结果（本来就合规，未改动）
- `config/privilege` 为 `run-as: package` + 独立用户 `xte`，无 root 常驻；
- `manifest` 有 `service_port=34500` + `checkport=true`；
- 无 GPU 依赖，未 `join-groups`；
- 写入路径全部为 `DATA_DIR/sources/src_<sha1>.m3u`（文件名由服务端生成，不取用户输入）。
- 独立端口已自带鉴权（统一网关为可选项，后续如需接入再评估）。

## v5.2.12 (2026-12-08) — 本地源路径白名单（商店审核第二轮驳回）

> 审核原文：「本地播放源路径可读取 /etc/passwd，并接受 /tmp、/、./，未限制在 /vol*。请限制文件接口路径」

旧版 `POST /api/sources` 接受 `type: 'local'` + 任意路径，`refreshSource()` 直接 `fs.readFileSync(src.url)`
→ 管理台可以借「本地源」读取 NAS 上任意文件（`/etc/passwd`、`/proc/...`、甚至 `/`）。

### 后端
- 新增 `localPathAllowed(rawPath)`：只接受**绝对路径**；拒绝含 `..` 的路径；
  `fs.realpathSync()` 解析后必须落在 `/vol1~/vol20`、`DATA_DIR`（或 `XTE_LOCAL_SOURCE_ROOTS` 冒号分隔的额外根）之内；
  必须是普通文件、≤32MB。软链接跳出白名单同样被拒。
- `refreshSource()` 本地读取前强校验（兜底，任何调用路径都过闸）。
- `POST /api/sources`：`origin:'url'` 且 `http(s)://` → 强制 remote；其余绝对路径走白名单校验，失败回 400
  「本地源路径不被允许：…」。
- `PATCH /api/sources/:id`：改 `url`/`type` 同样过白名单（否则 PATCH 可绕过 POST）。

### 前端
- 输入框标签改为「远程 URL 或服务器本地路径，仅 /vol1~/vol20 与应用数据目录」，占位示例改为 `/vol1/1000/media/list.m3u`。
- 提交前预检：非 `/vol*` 直接提示并拒绝，含 `..` 提示；后端仍做最终校验。

### 实测（dev）
- `POST /api/sources {type:'local', url:'/etc/passwd'}` → 400「只允许 /vol1~/vol20 或应用数据目录下的文件」
- `/tmp/x.m3u`、`../etc/passwd`、`relative.m3u`、`/` 全部 400；`/vol3/@appdata/xte-iptv/data/sources/src_*.m3u` 正常导入
- `PATCH` 改成 `/etc/passwd` → 400；改成合法 `/vol*` 路径正常
- 现网两源（本来就是数据目录内的上传文件）刷新与播放无回归

## v5.2.11 (2026-12-06) — 防止密码哈希损坏导致永久锁死

排查「换假哈希后仍能登录」时查清了真相：那不是绕过——`authEnabled:false` 时 `/api/auth/login`
按设计直接放行（`未启用认证时直接放行`）。但顺带发现一个真实的**锁死风险**：

> 密码哈希是 `sha256(user:pass:salt)` 的 64 位十六进制。若 `config.json` 里的 `authPassHash`
> 被手工改坏、或将来 hash 算法变更导致旧值算不出来，`hashPass(...) === config.authPassHash`
> 永远为假 → **用户再也登不进去**，只能手改配置文件。

### 后端
- 新增 `hashLooksValid(h)`（`/^[0-9a-f]{64}$/i`）。
- `setupRequired()` 改为：无哈希 **或** 哈希格式不合法 → 都返回 true（页面进入「XTE 初始化」流程，
  可直接重设管理员账号），并打一条 warn：`管理员密码哈希格式异常，已回到初始化流程（可直接重设账号）`。
  只告警一次（`setupRequired._warned`）。
- 影响面：配置合法时行为完全不变；仅「哈希已损坏」这一种异常从「永久锁死」变成「可自助重设」。
  能改 `config.json` 的人本来就等于拥有该机器，因此不构成新的降权面。

### 前端（同版修复）
- 会话过期收敛：带旧令牌却收到 401 时清掉 `xte_token` 并跳回登录页。此前会持续重试失败请求，
  浏览器标签 CPU 100%、页面像卡死（实测可复现）。
- 设置页「管理访问认证」的新密码提示 `≥4 位` 改为「至少 6 位」，与后端校验一致。

### 实测
- 手工把 `authPassHash` 写成 `$scrypt$fake`：启动后 `/api/auth/status` 返回 `setupRequired:true`，
  首页出现「XTE 初始化」；用 `POST /api/auth/setup` 重设账号即恢复，日志有对应 warn。
- 正常实例（合法哈希）行为与 5.2.10 一致：初始化页/登录/令牌/播放链路无变化。

## v5.2.10 (2026-12-05) — FLV 直播每 3 分钟卡死

现场：用户「其他台都可以了，凤凰资讯台为什么播放一会就卡住不动了」。日志铁证：

```
06:41:10 WARN 在途分片超时中止 {"key":"/fengshows-info.flv","reason":"age","ageMs":182082,"bytes":24683015,"clients":1}
06:41:10 ERROR 分片流式传输中断 {"channel":"凤凰资讯","type":"timeout","error":"inflight-timeout"}
06:44:35 WARN 在途分片超时中止 … {"reason":"age","ageMs":180833,"bytes":24365784}
```

凤凰资讯/中文/香港是 `http://192.168.31.101:1905/fengshows-*.flv`（`video/x-flv`，chunked，无 Content-Length）
的**永不结束直播流**。`/proxy/ts/<id>.flv` 走 `serveSegment`，旧版不识别渐进式媒体：
① 数据无限累积进 `inflight.chunks`（3 分钟 24MB）；② `sweepInflight()` 按 `maxInflightMs=180s` 判「挂死」并
`aborter('inflight-timeout')` 掐断 → 播放器收到被截断的字节流，FLV 没有分片概念无法重试 → 画面定住。
HLS 频道不受影响（真有分片、超时可重试），所以表现为「只有凤凰卡」。

### 后端
- `serveSegment()` 开头新增 `isProgressiveMedia(targetUrl)` 判断 → 直接 `pipeUpstream(..., 'progressive-seg')`，
  不进会话缓冲/在途表/缓存，也不受任何年龄或总量限制（直播流不存在「完成」）。
- `sweepInflight()`：`age > maxAge` 强杀改为 `age > maxAge && !inf.live`（只对非直播连接生效），
  停滞判死（`inflightStallMs`）对两者都保留——真正挂住的直播流仍会被清掉。
- `fetchSegment()` 创建在途记录时标记 `live: isProgressiveMedia(url)`。
- `SegmentSession.prefetchAhead()` 对渐进式媒体直接返回：预取会开第二条永不断开的回源，纯浪费带宽与内存。

### 实测（dev 34555，数据复制现网）
- 210 秒长连：全程 `渐进式媒体直接透传（直播流不缓存）`，**无**「在途分片超时中止」，
  无 inflight 累积（旧版 3 分钟必现 24MB/age 180s 中止）。
- HLS 频道（CCTV1）播放与 `ffprobe` 无回归。

## v5.2.9 (2026-12-05) — 卡顿治理：码率适配 + 切换防抖 + IPv6 死跳转

现场（家里机 PC 客户端「隔一会卡一下」）实测：客户端只能稳定消费约 5.3 Mbps，而自动优选给它的是
7.7 Mbps 的源；服务端 `send-q` 长期写满（`rwnd_limited 61.6%`），日志 144 次「客户端接收缓慢」、
19 次「会话长期 stalled 自动断开」；同一时段 CCTV1 被自动切换 21 次（两个源来回弹）。

### 后端
- 新增 `config.maxBitrateKbps`（默认 6000，0=不限）：`sortGroupMembers()` 改用 `bitrateScore()`，
  优先「不超上限且不低于上限一半」的源；全部超限时取超出最少的一条（避免为了不超限掉到 1.6 Mbps 的 SD 源）。
  `POST /api/config` 支持该字段（校验 0 或 500~50000），改动后立即 `autoPickGroups()` 重选。
- 切换防抖：`TRANSIENT_FAIL_RE` 把超时/连接重置/不可达/源站繁忙归为抖动（需 2 次才切），
  确定性问题（4xx/5xx/非 HLS）才立即切；`GROUP_COOLDOWN_MS=90s` 内不再切（当前源累计失败 3 次可越过）；
  `groupHops` 连续切换超过 2 次 → `groupMute` 暂停该组 10 分钟；`noteGroupSuccess()` 清除计数与静音。
- 新增 `hasGlobalIPv6()`（60s 缓存，跳过 ULA/链路本地与虚拟网卡）：`fetchUpstream` 里遇到 302 到
  IPv6 字面地址且本机无公网 IPv6 时，记 `回源跳过 IPv6 目标` 并回到原始地址重新取 IPv4 节点（每请求最多 2 次）。

### 前端
- 设置页「播放引擎」新增「多源优选码率上限」下拉（0/3000/4500/6000/8000/12000），并说明「调低比选最高码率更不容易卡」。

### 实测
- 同一份现网数据（760 频道 / 98 个多源组）：CCTV1 由 7742 → 4250 kbps，CCTV5 由 8061 → 7592（不选 1633 的 SD 源），
  CCTV2 → 6828，湖南卫视 → 7371；`maxBitrateKbps=4000` 时 CCTV1 落到 3999。
- 死源演练：把当前源改成 `127.0.0.1:9` → 第 2 次失败才切换（1 次切换，之后 7 次请求稳定，无来回弹）；
  三个源全死时也只切 1 次、不抖动。
- IPv6 跳过：本机 `ip -6 addr` 只有 ULA，构造 302→`[2409:8087:…]` 的本地服务实测命中
  `回源跳过 IPv6 目标（本机无公网 IPv6）` 并继续取到 IPv4 内容；真实源上 35 次跳过。

## v5.2.8 (2026-12-04) — 修复：`/api/auth/status` 匿名泄露播放令牌

- **问题**：`GET /api/auth/status` 是免鉴权接口（供前端判断是否需要登录），但它返回了 `playAuth.token`——
  任何能访问 34500 的人（含公网扫描器）都能直接拿到播放令牌，从而绕过播放鉴权抓取全部频道地址。
  这与商店审核要求的「免鉴权接口不得泄露凭证」冲突。
- **修复**：仅当请求已登录时返回 `token` 与 `username`，匿名请求只回 `{authEnabled, authenticated, setupRequired, playAuth:{mode}}`。
  前端「设置 → 播放地址鉴权」面板在已登录状态下读取，功能不变。
- **实测**：匿名 `{"playAuth":{"mode":"token","token":""}}`；登录后返回完整令牌；`/m3u/inner.m3u8?k=<令牌>` 仍 200。
- 配套：`DS1/fnos-live/XTE-AUTH-HANDOVER.md`（给 PC 客户端会话的鉴权接入交接文档）。

## v5.2.7 (2026-12-04) — 服务端口可自定义 + 热切换

用户需求：「加入自定义端口」。

### 后端
- `PORT` 由 `const` 改为运行时可变的 `let PORT`，安装端口单独记为 `ENV_PORT`（`TRIM_SERVICE_PORT` 等环境变量）。
- 配置新增 `port`（1024~65535）：启动时 `config.port` 优先于安装端口；线路里端口等于安装端口的自动跟随新端口。
- `POST /api/config` 接受 `{port}`：先回响应，300ms 后 `switchPort()` 热切换监听（`server.close()` + `listen(新端口)`，
  Node18+ 先 `closeAllConnections()` 加速断开）；失败（`EADDRINUSE` 等）自动回滚到旧端口并删除 `config.port`。
- `GET /api/status` 新增 `port` / `defaultPort`。

### 前端
- 设置页新增「服务端口」面板：显示当前端口与安装端口、输入框（1024~65535）、「保存并切换端口」，
  二次确认后保存并自动跳转到新地址；说明桌面图标仍指向安装端口。

### 实测
- 全新目录 34516 → 保存 34517：新端口 200、旧端口关闭、`config.json` 的 `port` 与三条线路端口全部跟随。
- 占用 34599 后切过去：日志「切换服务端口失败，已回滚」，原端口仍 200、`config.port` 被删除。
- 重启后仍监听自定义端口；迁移来的 775 频道实例切到 34518 后，`/m3u/inner.m3u8` 地址与 `ffprobe`
  （h264 1920x1080 + aac）全部按新端口正常。

## v5.2.6 (2026-12-04) — 访问鉴权（商店审核要求）

### 背景
飞牛商店审核不通过：「Web 管理台默认未开启登录，监听公网 0.0.0.0:34500，可匿名读取直播源、
频道与配置，并获取播放列表。请补充访问鉴权。」

### 后端
- `DEFAULT_CONFIG`：`authEnabled` 默认 `true`；新增 `playAuth`（`'token' | 'off'`）与
  `playToken`（首启 `crypto.randomBytes(12).toString('hex')` 自动生成并落盘）。
- 首次初始化：`setupRequired()` = 未设置 `authPassHash`。此时
  `/` 返回初始化页（设置用户名 + 密码，≥6 位，两次输入），`/api/*` 除
  `login/status/setup` 外一律 `401 {setupRequired:true}`，
  播放链路返回 `503`（仅当频道数为 0 的全新安装，避免打断老用户正在用的电视订阅）。
- 管理登录加固：同一 IP 60 秒内失败 5 次 → `429`（`LOGIN_FAILS`）。
- 播放链路鉴权：`checkPlayAccess()` 接受 `?k=<playToken>`、已登录会话、HTTP Basic 三种身份；
  未通过返回 `401` + `WWW-Authenticate: Basic`（播放器可弹账号密码）。
- URL 生成统一走 `withPlayKey()`：`channelPlayUrl()`（/play、渐进式 /proxy/ts）、
  `rewriteMediaPlaylist().rewriteUri()`（分片/子清单/KEY/MAP/MEDIA）、多源优选 302 跳转地址。
- 新接口 `POST /api/auth/play {action:'on'|'off'|'regen'}`；`GET /api/auth/status` 与
  `/api/status` 返回 `playAuth:{mode,token}`、`setupRequired`、`username`。
- 升级兼容：若 `config.json` 里没有 `playAuth` 字段（≤5.2.5），首启置为 `'off'` 并写日志提示。

### 前端
- 设置页新增「播放地址鉴权」面板：令牌展示、开启/关闭、重置令牌（均二次确认）。
- 仪表盘播放地址自动带上令牌；「管理访问认证」文案改为不再声称「播放流不受影响」。

## v5.2.5 (2026-12-03) — 包名改为 xte-iptv + 全新图标（上架飞牛商店准备）

### 变更

- **`appname`: `xte` → `xte-iptv`**：飞牛商店「注册包名」要求 5~30 位，`xte` 仅 3 位无法注册。
  `manifest` 的 `display_name` 同步改为 `XTE-IPTV`，`desktop_applaunchname` 与 `app/ui/config`
  的键改为 `xte-iptv.Application`（桌面图标标题 `XTE-IPTV`）。
- **旧数据自动接管**（关键，避免改名后老用户数据"消失"）：`DATA_DIR` 首次启动时，若
  新目录中 `config/sources/channels/check/blocked/groups` 一个都不存在，且旧目录
  （默认 `/vol3/@appdata/xte/data`，可用 `XTE_LEGACY_DATA_DIRS` 覆盖，冒号分隔多路径）存在，
  则复制全部数据文件与 `sources/` 子目录，并写 `.legacy-migrated` 标记只执行一次。
  迁移结果同时输出到 stdout 与 INFO 日志「已从旧数据目录接管 …」。
- **全新图标**：`ICON.PNG`(64) / `ICON_256.PNG`(256) / `app/ui/images/icon_{64,256}.png`
  全部替换为紫蓝渐变圆角底 + 玻璃屏 + 渐变播放键 + 信号弧；源文件 `assets/icon.svg`，
  另导出 `assets/icon-512.png`、`assets/icon-1024.png` 供商店/宣传使用。
- **打包脚本**：适配 fnpack 1.3.3（新版默认要求开发者证书签名，未配置会直接 `Packing failed`）。
  `build-fpk.sh` 现在从 manifest 读取 `appname` 作为产物名来源，并在检测到证书未配置时自动加
  `--nosign`；可用 `FNPACK_SIGN=0` 强制不签名。导入证书：
  `fnpack cert import -key developer.key -crt developer.crt`。

### 验证

- dev 实例（`PORT=34511`，新数据目录 + 假「旧目录」）：首次启动日志
  `[migrate] 已从旧数据目录接管 /tmp/legacy-xte/data（config.json, sources.json, channels.json, blocked.json, groups.json, sources/）`，
  频道/源/屏蔽名单全部可用；二次启动不再迁移（`.legacy-migrated` 生效）。
- `/api/status` = `5.2.5`；`/` 页面版本串 `v5.2.5`。
- 打包产物 `dist/xte-5.2.5-x86_64.fpk` / `-aarch64.fpk`（约 195 KB），解包核对：`appname=xte-iptv`、
  `display_name=XTE-IPTV`、`platform=x86|arm`、`ICON.PNG` 64×64、`ICON_256.PNG` 256×256、
  `app.tgz` 内 `server/main.js` 与工作副本 sha256 一致。

# 更新日志

## v5.2.4 (2026-11-19) — 同名多源自动优选 + 故障自动切换

用户反馈：「同一个频道有好几个源，能不能自动切换质量最优的源」。现网 876 个频道里有 423 个
属于同名多源（119 组），此前这些源在播放列表里是平铺的，用户只能自己一个个试。

### 后端

- **分组** `groupKeyOf(ch)`：频道名归一化（`normChannelName()`：全角转半角、去括号、剥
  `超高清/高清/标清/4K/HD/UHD/线路N…` 等后缀、去标点空白）后作为组键；名称是「未知频道/频道NNN」
  这类垃圾名时退回 `tvg-id`，仍无则按 URL 单独成组（不聚合）。缓存按频道数组身份 + 长度失效。
- **优选打分** `groupMemberScore()`：近期失败次数（120s 内）升序 → 质量（`good=3 / fair=2 /
  unknown=1.5 / bad=0`）降序 → 码率降序 → 耗时升序 → 原始顺序，`sortGroupMembers()` 用于选源与展示。
- **列表去重** `dedupeChannels()`：`buildLinePlaylist` / `buildMergedPlaylist` / `serveMainPlaylist`
  统一走它，每个多源组只输出当前选中源；`?multi=all` 关闭去重。`/api/status` 增加
  `groups:{multi,involved,output}`。
- **故障切换** `noteGroupFailure(ch, reason, immediate)` / `noteGroupSuccess(ch)`：
  - 触发点：`servePlaylist` 上游非 HLS（502 分支，immediate）、回源/解析异常（catch 分支，immediate）、
    `serveSegment` 分片连续失败 ≥3 次、`/play` 入口非当前源；
  - 3 分钟窗口内失败 2 次（immediate 时 1 次）即切换，**优先挑窗口内没失败过的源**，避免两个坏源互跳；
  - 切换后 `302` 到 `/play/<newId>.m3u8?gsw=1`（`gsw=1` 防循环），播放器侧无感；
  - 已锁定（pin）的源不自动切换，只记日志「已锁定该源，连续失败仍按锁定播放」。
- **优选入口重定向** `groupRedirectTarget()` / `redirectToGroupPeer()`：只有 `/play/<id>.m3u8`
  入口会 302（`req._xtePlayEntry`），`/proxy/m3u8` 嵌套子清单不参与，目标必须不是 `bad`
  且近期没连续失败。实测：请求同组非当前源 → 302 到当前源；把当前源 URL 改成死地址 →
  一次失败即切到同组另一源并 302。
- **检测联动** `autoPickGroups()`：`startChannelCheck` 完成后按最新质量重选各组当前源（跳过锁定组）。
- **质量探测补强** `probeChannel()` 现在会跟进主播放列表（`#EXT-X-STREAM-INF`）到子清单再探测，
  最多 2 跳；否则「主清单能打开、子清单全挂」的源会被误判为优秀，多源优选就会总挑到它。
- **API**：`GET /api/groups` 返回全部多源组与当前选中的源（含各源质量/码率/失败次数）；
  `POST /api/groups` 支持 `{enabled|dedupe|autoFailover}`、`{pin:{key,id}}`、`{unpin:{key}}`、
  `{repick:{key}}`、`{repickAll:true}`。配置持久化到 `DATA_DIR/groups.json`。

### 前端

- 频道管理页新增「多源优选」面板：三个开关（启用 / 列表去重 / 自动切源）、组数汇总、
  每组一行（频道 / 源数 / 当前源下拉 / 状态徽标 / 「自动」按钮），组多时可「显示全部」。
- 频道列表名称后新增「N源」徽标，悬浮提示「同名多源 N 个，播放时自动选最优并支持故障切换」。

### 实测（现网数据副本，876 频道）

- 聚合：119 组同名多源（423 个源条目），播放列表 876 → **572** 条（`CCTV1` 3 条 → 1 条）。
- 全量质量检测 59s：优秀 769 / 一般 12 / 失效 95；检测完自动重选 119 组。
- 故障切换：把「大湾区卫视」当前源改成死地址 → 首次请求即 `302` 到同组另一源，日志
  `多源自动切换 {"fails":1,"reason":"connect ECONNREFUSED"}`。
- 主清单跟进修复后，此前被误判为「优秀」的自指主清单源（`4ca0cbacb44d602b`）正确判为
  「子播放列表无效」。
- CCTV1 经去重列表播放 `h264 1920x1080 + aac` 无回归。

## v5.2.3 (2026-11-19) — 检测源质量 + 失效频道可删除

用户需求：「优化检测源质量的功能，失效的源加入删除功能」。原实现的两个缺口：
1. 探测只产出 true/false，用户不知道「为什么不可用」，也不知道「能播但很卡的弱源」；
2. 失效频道只能停用；即便手动删除，`refreshSource()` 也会在下一次自动刷新（默认 30 分钟）时
   按源文件原样重建，删除等于没删 —— 因为没有「墓碑」机制。

### 后端

- **质量探测三级** `probeChannel()` 改写为返回对象：`{state:'good'|'fair'|'bad', reason, ms, segMs, bytes, kbps, kind, at}`
  - `good`：播放列表与首个分片都在 3s 内返回，首片体积正常；
  - `fair`：能播但响应偏慢（列表 >3s 或首片 >2s）、首片 <20KB、播放列表暂无分片（直播窗口为空）；
  - `bad`：取不到播放列表、返回 HTML/错误页、首个分片 4xx/5xx、连接重置、超时、域名解析失败等。
  - 附带 `ms`（总耗时）、`segMs`（首片耗时）、`bytes`（分片体积，取自 `Content-Range`）、
    `kbps`（按 `#EXTINF` 时长估算码率）、`reason`（中文可读原因，新增 `probeFailReason()` 翻译底层错误码）。
- **结果持久化**：检测结果写入 `DATA_DIR/check.json`（`{at, results:[[id, r], …]}`，上限 8000 条），
  启动时恢复，重启后频道列表仍能显示质量徽标。
- **按源汇总** `qualityBySource()`：`/api/sources` 每条源附带 `quality:{checked,good,fair,bad,okRate,name}`；
  `/api/channels/check` 附带 `sourceStats`。
- **屏蔽名单（墓碑）**：新增 `DATA_DIR/blocked.json`，`addBlockedChannels()` 按原始 URL 记录删除过的频道；
  `refreshSource()` 解析后先过滤这些地址并在日志里给出 `skippedByBlock`，彻底解决「删完又被刷回来」。
  上限 20000 条；删除源时连带清理该源的屏蔽记录。
- **新接口**：
  - `GET /api/channels/blocked` → `{count, items:[{url,name,sourceId,at}]}`
  - `POST /api/channels/blocked {action:'clear'}` 或 `{action:'restore', urls:[…]}` → 解除屏蔽并立即重新解析受影响的源，返回 `{removed,count,restored}`
  - `POST /api/channels/check` 新增 `sourceId`（只检测某一条源）
  - `POST /api/channels/batch` 的 `delete` 现在自动写墓碑（可用 `remember:false` 关闭）
- 检测并发 6 → 8，检测 UA 改为 `XTE-IPTV/5.2.3; +quality-check`。
- **顺带修掉两个回源层老 bug**（做批量检测时被放大，暴露出来）：
  1. **http→https 重定向后请求无效**：`fetchUpstream()` 的 `lib`/`agent` 按最初的 URL 选定，
     递归跟随 301/302 到 https 时仍用 `http` 模块，抛 `ERR_INVALID_PROTOCOL`——而这个异常发生在响应回调里，
     promise 既不 resolve 也不 reject，请求一直挂到 socket 超时。运营商源「301 到 https」非常常见，
     表现为「明明能播却被判失效/超时」。改为**按每一跳的协议重新选择 lib/agent**，并给 `lib.request()` 加
     try/catch（同步异常一律转 reject）。实测某山西频道 8s 超时 → 401ms 优秀。
  2. **`fetchText()` 可能永久悬挂**：原先只有 socket 空闲超时，遇到「隔几秒吐几个字节、永不结束」的网页/伪 m3u8
     会一直读下去（批量检测时 8 个 worker 全部卡死，进度停在 716/1230）。新增**硬总时长**（≥2× 空闲超时）
     与 **8MB 体积上限**，并监听 `aborted`/`close`；`startChannelCheck` 的 worker 再加一层 20s 总时限兜底。

### 前端

- 频道管理：「检测可用性」→「检测源质量」，新增质量列（优秀/一般/失效徽标，悬浮显示原因/耗时/码率）、
  顶部统计（上次检测时间 + 三级数量）、「只看失效」筛选；
  检测完成后依次询问「停用失效」「删除失效」，删除会明确提示「源刷新不会恢复，可在源管理页找回」。
- 源管理：新增「质量」列（可用率徽标 + 优/一般/失效明细）、每条源的「检测」按钮、
  新增「已删除的频道」面板（已屏蔽数量 + 解除全部屏蔽）。

## v5.2.2 (2026-11-17) — 内存泄漏治理（RSS 6.3GB）

现场：飞牛 NAS 连续运行 13h50m 后，`node server/main.js` 的 RSS 达 **6,624,732 kB（6.32GB）**，
而同一时刻 `process.memoryUsage().heapUsed` 只有 **74MB**，34500 端口活动连接为 0 —— 是堆外 Buffer 滞留，不是 JS 堆泄漏。
本版按「封住已知无界路径 + 全局预算 + 看门狗兜底」三层治理，并加了内存诊断日志方便下次直接定位。

### 已确认并封住的无界路径（本机实测复现）
1. **分片在途缓冲无上限**：`fetchSegment` 把上游数据全部塞进 `inflight.chunks`，只有上游 `end` 才 `Buffer.concat`。
   若分片地址实际是「永不结束的直播流」或源站不收尾，chunks 会按回源速度无限增长——
   本机用 4MB/s 的假分片复现：**60 秒就把 RSS 从 123MB 顶到 325MB，且客户端断开后不回落**。
   现在 `maxInflightMB`（默认 64MB）超限立即中止回源（播放器自动重试下一片），
   `sweepInflight()` 每 5s 清扫「20s 无新数据」或「存活超 180s」的在途分片。
   实测同一条假分片在 64MB 处被中止，RSS 稳定在 137MB。
2. **拼接后双份驻留**：`Buffer.concat` 后未释放 `chunks`，54MB 分片峰值要占 ~108MB。
   现在 concat 后立即 `chunks.length = 0`。
3. **每会话缓存无全局预算**：旧版每会话 96MB，N 路会话叠加无上限。新增跨会话总预算
   `globalCacheMB`（默认 192MB）与 `trimGlobalCache()`，超出按「最久未用」跨会话淘汰。
4. **大分片缓存纯亏**：4K 单分片 40~60MB，缓存里最多躺 1 片（现场日志 `hit:0, miss:142` 铁证命中率恒为 0），
   却要额外占 1~2 倍内存。新增 `segCacheMaxMB`（默认 24MB）：超限分片不写缓存、只直传播放器；
   同时关掉这类分片的预取（`_prefetchAllowed()`），省带宽也省内存。
5. **僵尸会话永不回收**：旧 `reapSessions()` 要求「`active<=0`」或「`lastSegServedAt` 有值」才回收，
   于是「播放器连上就挂死（active>0、从未送达分片）」的会话永久驻留；而汇总日志又把它判为「不可见」不打日志，
   能挂一整夜持续吃内存。现在以「最后一次真实活动」（客户端请求 / 分片送达 / 在途下载仍有数据）判定，
   超过 `stalledRecoverMs`(60s) 一律强制销毁并断开挂死连接；`destroy()` 同时补清 `badKeys`/`lastSegs`/`playlistRaw`。

### 新增内存看门狗（兜底任何未知泄漏）
- 每 15s 采样，`/api/status` 新增 `mem` 明细（rss/heap/external/arrayBuffers/会话数/在途字节/缓存字节）。
- 每 5 分钟写一条「内存诊断」日志（空闲时也写），下次异常可直接对照时间线。
- `memSoftLimitMB`(700) 超线：清空闲会话缓存 + 中止停滞回源，不改播放；
  `memHardLimitMB`(1300) 超线且当前无观众：**自动退出**，守护循环 3s 内拉起（飞牛现网实测有效）；
  有人在看则继续观察；`memForceLimitMB`(2600) 即使有人在看也重启，优先保整机。
- `cmd/main` 启动 node 时加 `MALLOC_ARENA_MAX=2`，减少 glibc 多 arena 碎片导致的 RSS 虚高。

### 验证
- 40MB 大分片播放 4 分钟：RSS 87→255MB 后**完全持平**（旧版同场景会持续增长），缓存恒为 0 不浪费。
- 真 4K 频道（3840x2160 hevc）连播 3 分钟：RSS 峰值 216MB，缓存 63MB，命中正常（hit 6/miss 26），停止后缓存归零。
- 真 CCTV1（1080p）：`ffprobe` h264+aac 正常，预取/缓存命中正常，无回归。
- 永不停歇的假分片：64MB 处中止，RSS 137MB 持平（旧版无上限）。
- 看门狗：把阈值调到 150/200MB，实测依次打出「清理空闲缓存」→「有观众暂不重启」→「无观众自动重启」，进程按预期退出。

## v5.2.1 (2026-11-11) — 修复「导入源后电视直播看不了」

实测环境：fnOS NAS（192.168.31.101，含 docker0/br-*/tailscale 多网卡），导入两份直播源
（iFansClub 聚合源 852 个频道 + 山西移动源 433 个频道），用 ffmpeg/ffprobe 模拟电视端播放器回归。

### 致命修复
1. **代理地址补回扩展名（全端不可播的根因）**
   - 现象：`ffmpeg -i http://NAS:34500/play/<id>.m3u8` 直接失败：
     `URL .../proxy/ts?sid=..&url=.. is not in allowed_segment_extensions`
   - 原因：分片地址路径是 `/proxy/ts`（无扩展名），ffmpeg 系 HLS 解析器按扩展名白名单拒收，
     电视盒子/Kodi/mpv/TiviMate 几乎都是 ffmpeg 内核 → 所有频道都播不了。
   - 修复：分片 `/proxy/ts/<sid>.ts`、子清单 `/proxy/m3u8/<sid>.m3u8`、密钥 `<sid>.key`、
     初始化段 `<sid>.mp4|.ts`；路由兼容旧格式（老播放器缓存里的旧地址仍可用）。
   - 回归：CCTV1（央视频中继）与山西移动 CCTV1 均 `ffprobe` 出 `h264 1920x1080 + aac`，`ffmpeg -t 8` 无错误。

2. **内网地址探测拿到 docker0 的 172.17.0.1（电视根本连不上）**
   - 旧实现遍历网卡取「最后一个私网 IPv4」，在本机实际返回 `172.17.0.1` →
     `/m3u/inner.m3u8` 里 1239 个频道地址全部指向 docker 网桥，局域网电视必然超时。
   - 修复：优先 `/proc/net/route` 默认路由网卡的地址；跳过 `docker/br-/veth/tailscale/zt/tun` 等；
     `resolvePlaybackBase()` 在「内网线路未显式填 host」时优先用**本次请求的 Host**（含 `x-forwarded-host`）；
     新增 `XTE_LAN_IP` 环境变量可手工钉死。实测 `线路基地址 inner` 由 `172.17.0.1` 变为 `192.168.31.101`。

### 播放链路健壮性
3. **非 HLS 上游不再输出垃圾清单**：上游返回错误页/「需登录」文本时，旧版会把它改写成一条
   `/proxy/ts?url=<错误文案>` 丢给播放器（既无 `#EXTM3U` 也无 `#EXTINF`）。现要求上游必须含
   `#EXT-X-TARGETDURATION` / `#EXT-X-STREAM-INF` / `#EXT-X-MEDIA-SEQUENCE` / `#EXT-X-PLAYLIST-TYPE` /
   `#EXT-X-ENDLIST`，否则回 `502` + 原因；`SegmentSession.refresh()` 同步校验，绝不覆盖上一份可用索引。
4. **渐进式媒体直链**：mp4/flv/mkv 等非 HLS 频道在播放列表里直接给 `/proxy/ts/<id>.<ext>?url=`，
   保留客户端 `Range` 头（可拖动），不再当播放列表解析（公告/教程/回看频道恢复可播）。
5. **多码率主清单的音轨 URI**：`#EXT-X-MEDIA`（以及 `#EXT-X-I-FRAME-STREAM-INF`/`#EXT-X-SESSION-KEY`）
   的 `URI=` 此前未改写，播放器会去 XTE 上找 `/ysp-vip/xxx/audio.m3u8` → 404（有画面没声音/黑屏）。
6. **「按频道 ID 聚合」的源**：iFansClub 这类 `/629942219` 端点把子清单写成相对路径 `01.m3u8`，
   服务端实际按「频道目录」提供；旧版按 RFC 解析到 `/01.m3u8`，上游回 `地址格式错误`。
   现当基地址末段是纯数字频道 ID 且相对地址不含 `/` 时按目录方式解析。
7. **`#EXTINF` 解析**：标题按「引号外最后一个逗号」切分（台名含逗号不再截断）；
   兼容 `#EXTGRP:` 分组标签、UTF-8 BOM，避免导入后分组/台名错乱。

### 新增功能
8. **频道可用性检测**：`POST /api/channels/check`（后台任务，并发 6）+ `GET /api/channels/check`（进度），
   频道管理页新增「检测可用性」按钮，完成后可一键批量停用不可用频道。
   判定 = 播放列表必须是真 HLS + 试拉首个分片前 2KB。实测 117 个 CCTV 频道 14s 完成（100 可用 / 17 不可用）。

### 导入体验（针对「加了源却 0 频道」）
10. **源刷新错误人话化**：`ECONNRESET`/超时/`ENOTFOUND`/403/404/非 M3U 等错误翻译成可执行提示并落库到源记录
    （例：*源站连接被重置（raw.githubusercontent.com）：地址在当前网络已无法访问…… 请改用「本地上传」或「文本粘贴」导入*），
    源管理页用红色徽标 + 悬浮完整原因展示，不再只显示 `read ECONNRESET`。
11. **回源自动 IPv4 回退**：双栈环境里 IPv6 路由不通（DNS 先返回 AAAA、连接被 RST）时，自动改用 IPv4 重试一次
    （国内访问 GitHub raw 等典型场景）。

### 打包
9. 改用 **飞牛官方 `fnpack`（v1.2.4）** 打包，产物 `dist/xte-5.2.1-x86_64.fpk`、`dist/xte-5.2.1-aarch64.fpk`
   （`app.tgz` + `manifest`(含 checksum) + `cmd` + `config` + `wizard` 标准结构，两架构仅 `platform` 不同）。

### 已知上游问题（非本软件缺陷，已用上游原始地址交叉验证）
- iFansClub 聚合源中「央视频 VIP / 咪咕体育赛事 / 慢直播摄像头」大量频道上游已下线或需登录
  （直连返回 401/403、「需登录后观看」、「地址格式错误」），抽样 20 个中 8 个可播；
  山西移动源抽样 20/20 可播。死频道现在会被明确报错，并可用「检测可用性」一键停用。

---

## v5.2.0 (2026-09-14)
- 修复设置管理账户密码后登录无法进入主界面（登录会话改为 HttpOnly Cookie，整页导航也能保持登录态）。
- 频道导出支持四种地址方式：原始播放地址、内网地址、DDNS/IPv6 地址、FRP 地址，导出选中或全部均可任选。

## v5.1.1
- 修复添加源/刷新失败（`(intermediate value).catch is not a function`）导致频道列表为空。

## v5.1.0
- 管理后台新增用户名/密码认证（会话 token + HttpOnly Cookie）。

## v5.0.3
- 修复部分设备安装后白屏：桌面入口由 `iframe` 改为新窗口直连，规避混合内容拦截。
- 按架构拆分 x86 / ARM 安装包。

## v5.0.2
- 修复电视/平板/手机等非 PC 终端不能看：观众活动窗口 `activeWindowMs` 恢复 45s、会话 TTL 恢复 90s
  （旧配置启动时强制迁移到安全下限）。

## v5.0.1
- 回退 v5.0 的「预取提权」逻辑（会把每个预取分片销毁并重新下载），对齐 v4.1.2 在途下载复用。

## v5.0.0
- 频道导出（选中/列表/原始地址/多线路合并）、批量栏「导出」入口（**该版本存在致命预取 bug，请勿使用**）。

## v4.1.x
- 智能缓冲内核：分片预取、失败重试、坏片 `EXT-X-DISCONTINUITY` 跳过、索引刷新节流与序号守护、
  三线路（内网/IPv6/FRP）地址自动适配、多终端可达性模型（详见 AGENTS.md）。
