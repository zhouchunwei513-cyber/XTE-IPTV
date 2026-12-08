# XTE-IPTV 直播代理 (FPK) v5.2.13

## 项目概览
飞牛 NAS 上的 IPTV 直播代理服务。输出标准 HLS (m3u8 + TS)，无转码。
- **v5.2.13（当前）：按飞牛开发文档加固本地路径校验**
  - 官方原文照抄（改这块前必读）：所有接受用户路径的接口必须**后端**校验；只接受 `/vol*` 卷下绝对路径；
    不能仅用 `startsWith('/vol')`；要防 `../`、`%2e%2e%2f`、`/vol1/share-other` 这类前缀伪装、符号链接。
  - 现状：`localPathAllowed()` 根列表**只放 `/vol1~/vol20` + `DATA_DIR` + `XTE_LOCAL_SOURCE_ROOTS`**
    （曾含裸 `/vol`，等于放行 `/vol/*`，已删）；解析用 `realpathSync` 后按 `base + '/'` 边界比对；
    再 `lstat` 拒绝符号链接；含 `..`/控制字符/百分号解码后含 `..` 一律拒；只读普通文件 ≤32MB。
  - `cmd/main` 启动前若端口已被占用 → 写 `TRIM_TEMP_LOGFILE`「启动失败：端口 … 已被其他程序占用…」并非零退出。
  - 复核确认无需改动：`config/privilege` = `run-as: package` + 用户 `xte`（无 root 常驻）；`checkport=true` 已声明；
    落盘文件名由服务端生成（`src_<sha1>.m3u`），不接受用户给路径写文件。

- **v5.2.12（上一版）：本地源路径白名单（商店审核第二轮驳回）**
  - 驳回原文：「本地播放源路径可读取 /etc/passwd，并接受 /tmp、/、./，未限制在 /vol*」。
  - `localPathAllowed()`：绝对路径 + 无 `..` + `realpath` 落在 `/vol1~/vol20`、`DATA_DIR`、`XTE_LOCAL_SOURCE_ROOTS` 之内 + 普通文件 ≤32MB。
  - **三处闸门，缺一处就能绕过**：`refreshSource()`（兜底）、`POST /api/sources`、`PATCH /api/sources/:id`。
    新增任何「按用户给的路径读文件」的功能都必须复用 `localPathAllowed()`，**不要直接 `fs.readFileSync(userInput)`**。

- **v5.2.11（上一版）：防止密码哈希损坏导致永久锁死**
  - 现象排查：曾以为「假哈希 `$scrypt$fake` 仍能登录」是绕过，实为 `config.authEnabled === false` 时
    `/api/auth/login` 按设计放行（`未启用认证时直接放行`）。**不要删掉这条分支**，否则关闭认证后无法登录后台。
  - 真实风险：`authPassHash` 不合格式 → `hashPass()` 永不为真 → **永久锁死**（只能手改 config.json）。
  - 修复：`hashLooksValid()`（64 位 hex）+ `setupRequired()` 在哈希非法时也返回 true（回初始化流程可自助重设），
    只告警一次。合法配置行为不变。

- **v5.2.10（上一版）：FLV 直播每 3 分钟卡死**
  - **现象**：凤凰资讯/凤凰中文/凤凰香港（`fengshows-*.flv`，`video/x-flv`、chunked、无 Content-Length）
    播放约 3 分钟后画面定住；HLS 频道正常。
  - **根因**：这类是永不结束的直播流，但 `/proxy/ts/<id>.flv` 走的是 `serveSegment`，旧版不判渐进式媒体，
    把它当分片：数据无限累积（3 分钟 24MB）→ `sweepInflight()` 按 `maxInflightMs=180000` 判「挂死」并
    `aborter('inflight-timeout')` 掐断。日志 `在途分片超时中止 reason:"age" ageMs:182082` 是铁证。
    **直播流没有分片可重试，一旦被掐就是永久定住**，这与 HLS 的「坏片可跳过」完全不同。
  - **① 透传**：`serveSegment()` 开头 `if (isProgressiveMedia(targetUrl)) return pipeUpstream(..., 'progressive-seg')`，
    不进缓冲/在途表/缓存。**新增任何走 serveSegment 的路径都要先判渐进式媒体。**
  - **② 在途清扫**：`age > maxAge` → `age > maxAge && !inf.live`（`fetchSegment` 建记录时 `live: isProgressiveMedia(url)`），
    停滞判死保留（真挂住的直播流仍清掉）。
  - **③ 预取**：`prefetchAhead()` 遇渐进式媒体直接 return（预取会开第二条永不断开的回源）。
  - **④ 实测**：dev 34555 长连 210s 全程「渐进式媒体直接透传（直播流不缓存）」、无 age 中止、无 24MB 累积；HLS 无回归。

- **v5.2.8（上一版）：卡顿治理——码率适配 + 切换防抖 + IPv6 死跳转**
  - **现场**：家里机 PC 客户端「隔一会卡一下」。实测客户端只能稳定消费 ~5.3 Mbps（`ss` 显示
    `rwnd_limited 61.6%`、Send-Q 长期 5MB），而多源优选按「码率越高越好」给它选了 7.7 Mbps 的源；
    同时 CCTV1 在 1 小时内被自动切换 21 次（两个源互相弹），每次切换都重建会话 → 卡。
  - **① 码率适配** `config.maxBitrateKbps`（默认 6000，0=不限）+ `bitrateScore()`：
    tier0 = 不超上限且 ≥上限一半（按码率降序）；tier1 = 超上限或画质腰斩（按「偏离上限」排序，越接近越好）。
    **不要退回「kbps 越大越优先」**——现网 CCTV1 三条源 7742/4250/3999，旧规则必然选 7742（压死客户端）；
    也**不要改成「只挑不超上限的最高」**——CCTV5 会掉到 1633 的 SD 源。
  - **② 切换防抖** `TRANSIENT_FAIL_RE`（超时/ECONNRESET/ENETUNREACH/源站繁忙…）抖动需 2 次才切，
    确定性问题 1 次即切；`GROUP_COOLDOWN_MS=90s` 冷却（当前源失败 ≥3 次可越过）；
    `groupHops` 连续切换 >2 次 → `groupMute` 停 10 分钟；`noteGroupSuccess()` 清计数与静音。
  - **③ IPv6 死跳转** `hasGlobalIPv6()`（60s 缓存；跳过 ULA/链路本地/虚拟网卡）。本机无公网 IPv6 时
    `fetchUpstream` 遇 302→IPv6 字面地址直接放弃该跳，回原始地址取 IPv4 节点（`v6Skips` ≤2）。
    现网 80% 的跳转是 IPv6（5054 vs 1226），旧逻辑每片都白等一次 ENETUNREACH。
  - **④ 前端**：设置页「多源优选码率上限」下拉（0/3000/4500/6000/8000/12000）。
  - **⑤ 实测**：CCTV1 7742→4250、CCTV5 8061→7592、CCTV2→6828、湖南卫视→7371；上限设 4000 时 CCTV1→3999；
    死源演练只切 1 次不抖；构造 302→`[2409:…]` 命中「回源跳过 IPv6 目标」。

- **v5.2.8（上一版）：修复 `/api/auth/status` 匿名泄露播放令牌**
  - **问题**：该接口为了免鉴权（前端判断是否需要登录）而公开，却把 `playAuth.token` 一起返回 →
    能访问端口的人可直接拿令牌绕过播放鉴权。审核视角等同于「免鉴权接口泄露凭证」。
  - **修复**：`token`/`username` 仅在已登录时返回，匿名只回 `{authEnabled, authenticated, setupRequired, playAuth:{mode}}`。
    **新增免鉴权接口时，任何凭证字段都必须按 `isAuthenticated()` 收敛。**
  - 实测：匿名 token 为空、登录后完整；`?k=` 播放链路无回归。

- **v5.2.7（上一版）：服务端口可自定义（热切换）**
  - **需求**：用户「加入自定义端口」。
  - **① 端口来源**：`ENV_PORT`（`TRIM_SERVICE_PORT`/`FPK_SERVICE_PORT`/`DEPLOY_RUN_PORT`/`PORT`，默认 34500）是安装端口；
    `let PORT` 是运行端口，启动时若 `config.port` 合法（1~65535，UI 限 1024~65535）则覆盖。**`PORT` 不能再用 `const`**，
    否则切端口要整体重启。
  - **② 线路跟进** `followLinePorts(candidates, toPort)`：只改端口「原本等于安装端口/旧监听端口」的线路，
    用户显式设过的其它端口不动。否则播放列表仍指向旧端口，电视直接播不了。
  - **③ 热切换** `switchPort(nextPort)`：`closeAllConnections()` → `server.close()` → `listen(nextPort)`；
    失败（`EADDRINUSE`/权限）→ 删除 `config.port` + 回滚 `listen(prevPort)` + error 日志「切换服务端口失败，已回滚」。
    **必须保留回滚**，否则用户填错端口就再也进不去后台。
  - **④ 接口**：`POST /api/config {port}`（先 `sendJson` 再 `setTimeout(switchPort, 300)`，否则会把当前请求掐断）；
    `GET /api/status` 增 `port`/`defaultPort`；`GET /api/config` 直接含 `port`。
  - **⑤ 前端**：设置页「服务端口」面板（当前/安装端口提示、输入框、二次确认、成功后自动跳新地址）。
  - **⑥ 已知限制**：`app/ui/config` 的桌面快捷方式端口是打包时写死的 34500，改端口后桌面图标仍指向旧端口，
    需用 `http://<NAS>:新端口/` 访问（README 已注明）。
  - **⑦ 实测**：34516→34517 新端口 200/旧端口关闭/线路端口跟随；占用 34599 切换 → 回滚且原端口 200；
    重启后仍用自定义端口；775 频道实例切 34518 后列表地址与 ffprobe（h264 1080p+aac）正常。

- **v5.2.6（上一版）：访问鉴权（商店审核要求）**
  - **背景**：飞牛商店审核驳回「Web 管理台默认未开启登录，监听 0.0.0.0:34500，可匿名读取直播源、频道与配置，
    并获取播放列表。请补充访问鉴权」。**不要再把默认值改回 `authEnabled:false` / `playAuth:'off'`**，
    否则会再次被驳回。
  - **① 首次强制初始化**：`setupRequired()` = `!config.authPassHash`。全新安装打开首页只能看到初始化页
    （用户名 + 密码两次输入，密码 ≥6 位），`/api/*` 除 `login/status/setup` 外一律
    `401 {setupRequired:true}`；播放链路在「频道数为 0」时返回 503 提示先初始化。
    **注意：判据必须是「频道数为 0」，因为老用户升级时频道已存在，不能把人家的电视订阅掐断。**
  - **② 管理登录加固**：`LOGIN_FAILS` 按 IP 记失败，60 秒窗口内 5 次即 `429`；成功后清零。
  - **③ 播放地址令牌**：`config.playAuth`（`'token'` 默认 / `'off'`）+ `config.playToken`
    （`crypto.randomBytes(12).toString('hex')`，首启生成并立即 `saveJson` 落盘，否则重启换令牌会让所有订阅失效）。
    `checkPlayAccess()` 接受三种身份：`?k=<playToken>`、已登录会话、HTTP Basic（`http://user:pass@host:port/...`）；
    未通过 → `401` + `WWW-Authenticate: Basic`，播放器可自行弹账号密码框。
  - **④ 改写点（漏一处就会 401）**：所有播放地址生成必须过 `withPlayKey()`——
    `channelPlayUrl()`（`/play/{id}.m3u8`、渐进式 `/proxy/ts/{id}.<ext>`）、
    `rewriteMediaPlaylist()` 里的 `rewriteUri()`（分片/子清单/EXT-X-KEY/EXT-X-MAP/EXT-X-MEDIA）、
    多源优选的 302 `Location`。新增任何拼播放地址的代码都要跟进。
  - **⑤ 升级兼容**：`config.json` 里没有 `playAuth` 字段（≤5.2.5）时首启置 `'off'` 并 warn 提示，
    避免已填进电视的旧地址突然失效；界面「设置 → 播放地址鉴权」可一键开启/关闭/重置令牌。
  - **⑥ 接口**：`POST /api/auth/play {action:'on'|'off'|'regen'}`（需登录）；
    `GET /api/auth/status` 与 `/api/status` 返回 `{authEnabled, setupRequired, username, playAuth:{mode,token}}`。
  - **⑦ 前端**：设置页「播放地址鉴权」面板（令牌只读展示 + 开启/关闭/重置，均二次确认）；
    仪表盘播放地址由 `withPlayKeyFE()` 自动补 `?k=`；`loadDash()` 从 `/api/status` 取令牌。
  - **⑧ 实测**：全新目录 → 首页初始化页、`/api/status` 401、`/m3u/inner.m3u8` 503；
    设账号后 `/m3u/inner.m3u8` 无 `k` 得 401、带 `k` 得 200（533 条），分片带 `k` 200/10.4MB、去掉 `k` 401，
    `ffprobe` 整链 `h264 1920x1080 + aac`；HTTP Basic 正确 200 / 错误 401；连错 5 次第 6 次 429；
    升级目录（旧 config 无 `playAuth`）→ 播放列表 200 匿名可播、首页仍要求初始化；`on/off/regen` 三个动作均生效。

- **v5.2.5（上一版）：包名 xte → xte-iptv + 新图标（上架商店）**
  - **为什么要改**：飞牛商店「注册包名」要求 5~30 位，旧 `appname = xte` 只有 3 位，无法注册。
    `manifest` 现为 `appname = xte-iptv`、`display_name = XTE-IPTV`、`desktop_applaunchname = xte-iptv.Application`，
    `app/ui/config` 的键同步改为 `xte-iptv.Application`（改一处漏一处会导致桌面图标点不开）。
  - **旧数据自动接管**：`main.js` 顶部 `migrateLegacyData()` 在 `DATA_DIR` 建好后、读配置之前执行：
    新目录里 `config/sources/channels/check/blocked/groups` 全都不存在 + 旧目录存在（默认
    `/vol3/@appdata/xte/data`，`XTE_LEGACY_DATA_DIRS` 可覆盖，冒号分隔）→ 复制文件与 `sources/`，
    写 `.legacy-migrated` 只跑一次。**改名类改动必须保留这段，否则老用户升级等于全新安装。**
  - **图标**：`assets/icon.svg` 是唯一源文件（紫蓝渐变圆角底 + 玻璃屏 + 渐变播放键 + 信号弧），
    由它导出 `ICON.PNG`(64)/`ICON_256.PNG`(256)/`app/ui/images/icon_{64,256}.png` 与
    `assets/icon-512.png`、`assets/icon-1024.png`。渲染方式：chromium headless 截图 1024 再 LANCZOS 缩放。
  - **打包**：fnpack 1.3.3 起默认要求开发者证书，未导入会报 `Packing failed. Developer certificate is not configured.`。
    `build-fpk.sh` 检测 `fnpack cert status`，未配置则自动 `--nosign`（本地/手动安装可用）；
    上架前需 `fnpack cert import -key developer.key -crt developer.crt`（开发者中心下发）。
    产物名从 manifest 的 `appname` 推导，`dist/xte-<ver>-<arch>.fpk`。
  - **实测**：dev 新目录 + 假旧目录首次启动命中迁移、二次启动不重复；`/api/status`=5.2.5；包内 manifest/图标/载荷校验一致。

- **v5.2.4（上一版）：同名多源自动优选 + 故障自动切换**
  - **需求**：用户「同一个频道有好几个源，能不能自动切换质量最优的源」。现网 876 频道里 423 个
    属于同名多源（119 组），此前平铺在播放列表里，用户只能自己试。
  - **① 分组** `groupKeyOf(ch)` = `n:` + `normChannelName(name)`（全角转半角、去括号、剥
    超高清/高清/标清/4K/HD/UHD/线路N 后缀、去标点空白、小写）→ 垃圾名回落 `id:` + 归一 tvgId →
    `u:` + url 不聚合。`channelGroupMap()` 以「频道数组身份 + 长度 + GROUP_GEN」为缓存键，
    `invalidateGroups()` 在源刷新/批量删除后调用。
  - **② 打分** `groupMemberScore()`：近期失败（120s）升序 → 质量 good3/fair2/unknown1.5/bad0 降序 →
    kbps 降序 → ms 升序 → 原始顺序（`sortGroupMembers(g, excludeId)`）。
  - **③ 去重** `dedupeChannels(list, allowAll)` 接入 `buildLinePlaylist`/`buildMergedPlaylist`/
    `serveMainPlaylist`；`?multi=all` 关闭。实测 876 → 572（CCTV1 3→1）。
  - **④ 切换** `noteGroupFailure(ch, reason, immediate)`：3 分钟窗口内 2 次（immediate=1 次）切换，
    优先挑窗口内无失败记录的源；`GROUP_RUNTIME` 记 currentId，`GROUP_PREF.lastGood` 落盘。
    切换后 `redirectToGroupPeer()` 302 到 `/play/<newId>.m3u8?gsw=1`（`gsw=1` 防循环），
    只有 `/play` 入口（`req._xtePlayEntry`）会 302，`/proxy/m3u8` 嵌套清单不参与；pin 的源不自动切。
    触发点：上游非 HLS、回源/解析异常、`serveSegment` 分片连续失败≥3、`/play` 请求非当前源。
  - **⑤ 探测补强** `probeChannel()` 现在跟进主清单（`#EXT-X-STREAM-INF`，`firstVariantUri()`）最多 2 跳
    再探分片 —— 否则「主清单能开、子清单全挂」的源会被误判优秀，优选总挑它。
  - **⑥ 检测联动** `autoPickGroups()` 在 `startChannelCheck` 完成后重选全部未锁定组。
  - **⑦ API** `GET /api/groups`（组 + 各源质量 + 当前选中）、`POST /api/groups`（开关/pin/unpin/
    repick/repickAll），持久化 `DATA_DIR/groups.json`；`/api/status` 增 `groups:{multi,involved,output}`。
  - **⑧ 前端** 频道管理页「多源优选」面板（三开关 + 组表 + 下拉锁定 + 自动按钮）+ 频道行「N源」徽标。
  - **实测**：119 组 / 423 源条目，列表 876→572；全量检测 59s（优秀 769 / 一般 12 / 失效 95）；
    死源一次失败即 302 切换；CCTV1 播放 `h264 1920x1080 + aac` 无回归。
- **v5.2.3（上一版）：检测源质量（三级）+ 失效频道可删除（墓碑屏蔽名单）**
  - **需求**：用户「优化检测源质量的功能，失效的源加入删除功能」。旧实现两个缺口：①探测只产出 true/false，
    用户既不知道「为什么不可用」，也看不到「能播但很卡的弱源」；②失效频道只能停用，手动删掉后
    `refreshSource()` 30 分钟自动刷新会按源原样重建 —— **删除等于没删**（无墓碑机制）。
  - **① 三级质量探测**：`probeChannel(ch)` 改为返回 `{state:'good'|'fair'|'bad', reason, ms, segMs, bytes, kbps, kind, at}`。
    `good`=列表与首个分片都在 3s 内且分片体积正常；`fair`=能播但慢（列表 >3s 或首片 >2s）、首片 <20KB、
    播放列表暂无分片（直播窗口空）；`bad`=取不到列表 / 返回 HTML 错误页 / 首片 4xx-5xx / 连接重置 / 超时 / 域名解析失败。
    `reason` 由新增 `probeFailReason()` 把底层错误码翻成中文；`kbps` 按 `#EXTINF` 时长 + `Content-Range` 总长估算。
    **不要把探测改回只返回布尔值**，前端徽标与「失败原因」都依赖这些字段。
  - **② 结果持久化**：写入 `DATA_DIR/check.json`（`{at, results:[[id, r], …]}`，上限 8000 条），启动时
    `restoreLastCheck()` 恢复 → 重启后频道列表仍显示质量徽标。检测并发 6→8，UA `XTE-IPTV/5.2.3; +quality-check`。
  - **③ 墓碑屏蔽名单（关键）**：新增 `DATA_DIR/blocked.json`（`addBlockedChannels()/blockedUrlSet()/persistBlocked()`，
    上限 20000 条）。`refreshSource()` 解析后先过滤名单内 URL，并在返回值/日志里给 `skippedByBlock` —— 这是
    保证「删除的频道不会被自动刷新刷回来」的唯一机制，**任何绕过它的频道重建路径都会让删除功能失效**。
    `DELETE /api/sources/:id` 会连带清理该源的屏蔽记录。
  - **④ 接口**：`GET /api/channels/blocked`（`{count, items}`）、`POST /api/channels/blocked`
    （`{action:'clear'}` 或 `{urls:[…]}` → 解除并立即 `refreshSource` 受影响的源，返回 `{removed,count,restored}`，
    `restored` 用频道数差值算）；`POST /api/channels/check` 支持 `sourceId` 只检测某条源；
    `POST /api/channels/batch` 的 `delete` 自动写墓碑（`remember:false` 可关）；`/api/sources` 每条源附带
    `quality:{checked,good,fair,bad,okRate}`（由 `qualityBySource()` 汇总）。
  - **⑤ 前端**：频道页「检测可用性」→「检测源质量」，新增质量列徽标（悬浮显示原因/耗时/码率）、
    顶部「上次检测时间 + 优秀/一般/失效」统计、「只看失效」筛选；检测完成后依次询问「停用失效」「删除失效」
    （删除会提示已写入屏蔽名单、可在源管理页找回）。源管理页新增质量列（可用率徽标）与每行「检测」按钮，
    以及「已删除的频道」面板（已屏蔽数量 + 解除全部屏蔽）。
  - **⑥ 实测**：24 频道抽样 9.0s → 优秀 17 / 一般 1 / 失效 6（「域名解析失败」「访问超时（8s）」
    「不是有效的 HLS 播放列表」「分片仅 1KB」）；删除 6 个失效后刷新两源 `skippedByBlock`=1/5，频道数保持 1224
    **未复活**；解除屏蔽后回到 1230；重启后质量结果仍从 check.json 恢复。
  - **⑦ 顺手修掉的回源层老 bug（重要）**：
    ① `fetchUpstream()` 原先按**最初 URL** 选 `lib`/`agent`，跟随 http→https 重定向时仍用 `http` 模块 →
    抛 `ERR_INVALID_PROTOCOL`，且异常发生在响应回调里 → **promise 既不 resolve 也不 reject**，请求挂到 socket 超时；
    运营商源大量「301 到 https」，表现为「能播却判失效」。现在**按每一跳协议重选 lib/agent**，并给
    `lib.request()` 包 try/catch（同步异常转 reject）。**改这块代码时必须保持逐跳选择。**
    ② `fetchText()` 增加硬总时长（≥2× 空闲超时）+ 8MB 体积上限 + `aborted/close` 监听，
    防止「永久 trickle」的伪 m3u8 把刷新/检测挂死；检测 worker 另有 20s 总时限。
  - **⑧ 实测（全量 1230 频道，约 3~4 分钟，并发 8）**：优秀 830 / 一般 51 / 失效 349；
    原因分布：访问超时 103、不是有效 HLS 81、返回网页 58、upstream status 47、域名解析失败 23、
    连接中止 15、首片 4xx/5xx 12；按源可用率：大苏打 89%、大苏打的 63%。
    抽样 24 频道 9.0s：优秀 17 / 一般 1 / 失效 6；删除 6 个失效后刷新两源 `skippedByBlock`=1/5、
    频道数保持 1224 **未复活**；解除屏蔽后回到 1230；重启后质量结果仍从 check.json 恢复。

- **v5.2.2：内存泄漏治理（现场 RSS 6.32GB，heap 仅 74MB）**
  - **现场证据**：飞牛上运行 13h50m 后 RSS 6,624,732kB、`VmData` 6.9GB、34500 端口活动连接 **0**；
    日志汇总行 `memRSS_MB` 2.3~2.4GB 而 `memHeap_MB` 仅 74MB → **堆外 Buffer 滞留**，不是 JS 堆泄漏。
    最后一个会话 `北京卫视4K`（4K 单分片 50~54MB）`hit` 恒为 0、`miss` 142 → 大分片缓存纯占内存、零收益。
  - **① 在途分片无上限（实测可复现）**：`fetchSegment` 把所有数据 `push` 进 `inflight.chunks`，只有上游 `end`
    才 `Buffer.concat`；若分片 URL 实际是「永不结束的直播流」（源站异常/中继把 m3u8 当分片返回），内存按回源速度无限涨。
    本机用 4MB/s 假分片复现：**60s 收到 238MB，RSS 123→325MB 线性上涨，断开后不回落**。
    修复：`maxInflightMB`(64) 超限 → `aborter('segment-too-large')` 中止回源（播放器自动重试下一片）；
    `sweepInflight()` 每 5s 清扫「20s 无新数据」(`inflightStallMs`) 或「存活 >180s」(`maxInflightMs`) 的在途下载。
    **切勿再加「无限累积 chunks 再拼接」的写法。**
  - **② 拼接后双份驻留**：`Buffer.concat` 后不释放 `chunks`，54MB 分片峰值占 ~108MB → 拼接后立即 `chunks.length = 0`。
  - **③ 缓存无全局预算**：旧版仅每会话 96MB，N 路会话叠加无上限。新增全局账本 `CACHE_STATE.bytes` +
    `globalCacheMB`(192) + `trimGlobalCache()`（超出按分片 `at` 升序跨会话淘汰至 80%）。
    `put()`/`evict()`/`destroy()` 必须**同步维护** `CACHE_STATE.bytes`，漏一处就会算错预算。
  - **④ 大分片不该进缓存**：`segCacheMaxMB`(24) 以上不写缓存、只直传；`_prefetchAllowed()` 对
    `_avgSegBytes > segCacheMaxMB` 直接返回 false（大分片预取与实时流抢带宽且命中率为 0）。
  - **⑤ 僵尸会话永不回收**：旧 `reapSessions()` 的 stalled 分支要求 `lastSegServedAt` 有值，于是「播放器连上就挂死
    （active>0、从未送达分片）」的会话永久驻留，且 30s 汇总因 `visible=false` 不打日志 → 能挂一整夜。
    修复：改用「最后真实活动」`max(lastClientAt, lastSegServedAt, inflight.lastDataAt)`，超 `stalledRecoverMs`(60s)
    强制 `destroy({closeClients:true})`；`destroy()` 补清 `badKeys`/`lastSegs`/`playlistRaw` 并中止在途回源。
  - **⑥ 内存看门狗（兜底未知泄漏）**：每 15s 采样；`memSoftLimitMB`(700) 清空闲会话缓存+中止停滞回源；
    `memHardLimitMB`(1300) 且无人观看 → **自动退出**，`cmd/main` 守护循环 3s 内拉起；有观众只告警；
    `memForceLimitMB`(2600) 即使有观众也退出，优先保整机。`/api/status` 新增 `mem` 明细
    （rss/heap/external/arrayBuffers/会话数/在途字节/缓存字节），每 5 分钟写一条「内存诊断」日志。
    `cmd/main` spawn node 时加 `MALLOC_ARENA_MAX=2`（抑制 glibc 多 arena 碎片虚高）。
  - **实测**：40MB 大分片连播 4 分钟 RSS 87→255MB 后**完全持平**（旧版同场景持续上涨）；真 4K(3840x2160 hevc)
    连播 3 分钟峰值 216MB、停止后缓存归零、hit 6/miss 26 正常；真 CCTV1 `ffprobe` h264+aac 无回归；
    永不停歇假分片在 64MB 处被中止（RSS 137MB 持平）；看门狗阈值调 150/200MB 后三档日志与自动重启均按预期触发。

- **v5.2.1：修复「导入源后电视直播看不了」+ 频道可用性检测**（实测对象：iFansClub 聚合源 852 频道 + 山西移动源 433 频道）
  - **① 全端不可播的根因——代理地址没有扩展名**：分片地址原为 `/proxy/ts?sid=..&url=..`，路径末尾无 `.ts`，
    ffmpeg 系 HLS 解析器命中 `allowed_segment_extensions` 白名单直接拒播
    （`URL ... is not in allowed_segment_extensions`，`ffmpeg -i /play/<id>.m3u8` 必现）。
    电视盒子/Kodi/mpv/TiviMate 几乎都是 ffmpeg 内核，所以表现是「导入源后全都看不了」。
    修复：`/proxy/ts/<sid>.ts`、`/proxy/m3u8/<sid>.m3u8`、密钥 `<sid>.key`、初始化段 `<sid>.mp4|.ts`；
    服务器路由改为前缀匹配（`/proxy/ts` 与 `/proxy/ts/...` 都接受），老播放器缓存的旧地址仍可用。
    **切勿再把代理 URL 写成无扩展名形式**，否则电视端全灭。
  - **② 内网地址探测拿到 docker0（`172.17.0.1`）**：旧 `detectLanIp()` 遍历网卡 `unshift` 私网地址后取 `cands[0]`，
    在有 docker0/br-*/tailscale 的飞牛上返回的是虚拟网桥，`/m3u/inner.m3u8` 里所有频道地址指向 172.17.0.1，
    局域网电视必然连不上。修复：优先 `/proc/net/route` 默认路由网卡的 IPv4；跳过
    `docker/br-/veth/virbr/vmnet/tun/tap/tailscale/zt/utun/wg/lo`；结果缓存 60s；支持 `XTE_LAN_IP` 覆盖。
    `resolvePlaybackBase()` 在「内网线路未显式填 host」时优先用**本次请求的 Host**（新增 `requestBase()` 支持
    `x-forwarded-host`/`x-forwarded-proto`），只有请求本身是回环才回落探测值。
    实测启动日志 `线路基地址 inner` 由 `http://172.17.0.1:34500` 变为 `http://192.168.31.101:34500`。
  - **③ 上游非 HLS 时不再输出垃圾清单**：新增 `isHlsPlaylistText()`，必须含
    `#EXT-X-TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE|PLAYLIST-TYPE|ENDLIST`（RFC 8216 必备标签）才算 HLS；
    否则 `servePlaylist` 回 `502` + 可读原因，`SegmentSession.refresh()` 直接抛 `upstream-not-hls` 且不覆盖旧索引。
    背景：iFansClub 把「频道列表」当播放列表返回（只有 `#EXTM3U`+`#EXTINF`+`x-tvg-url`），旧版会改写成一条
    `/proxy/ts?url=<错误文案>` 的垃圾清单。
  - **④ 渐进式媒体直链**：mp4/flv/mkv/mp3 等频道在列表里直接给 `/proxy/ts/<id>.<ext>?url=`（`channelPlayUrl()`），
    `servePlaylist`/`serveSegment` 遇到这类 URL 直接 `pipeUpstream`（透传 Range，可拖动，不进分片缓存）。
  - **⑤ 主清单音轨 URI**：`#EXT-X-MEDIA`、`#EXT-X-I-FRAME-STREAM-INF`、`#EXT-X-SESSION-KEY` 的 `URI=` 一并改写
    （此前漏改 → 播放器去 XTE 找 `/ysp-vip/xxx/audio.m3u8` 404 → 有画面没声音/黑屏）。
  - **⑥ 数字频道 ID 端点**：`absUrl()` 在「基地址末段是纯数字（≥4 位）+ 相对地址不含 `/`」时按目录方式解析
    （`/629942219` + `01.m3u8` → `/629942219/01.m3u8`），符合 iFansClub/咪咕中继的实际行为；
    按 RFC 解析成 `/01.m3u8` 时上游回 `地址格式错误`。
  - **⑦ `#EXTINF` 解析**：标题改用「引号外最后一个逗号」切分（`lastCommaOutsideQuotes()`，台名含逗号不再截断），
    支持 `#EXTGRP:` 分组与 UTF-8 BOM；误把多码率主清单当源导入时清空上一频道属性。
  - **⑧ 频道可用性检测（新功能）**：`POST /api/channels/check`（后台任务，并发 6，body `{all|ids|q, disableBad}`）
    + `GET /api/channels/check`（进度/结果，含 `badIds`）；判定 = 播放列表必须为真 HLS + 试拉首个分片前 2KB。
    频道管理页「检测可用性」按钮轮询进度，完成后可一键 `batch action=disable`。实测 117 个 CCTV 频道 14s（100 可用/17 不可用）。
  - **⑩ 导入体验**：`humanizeSourceError()` 把 `ECONNRESET`/超时/`ENOTFOUND`/403/404/非 M3U 翻译成可执行提示并写入
    `src.error`（源管理页红色徽标 + 悬浮全文）；`fetchUpstream` 在 `ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|
    EADDRNOTAVAIL|EAI_AGAIN` 时自动以 **IPv4 重试一次**（双栈环境 IPv6 路由常不通）。
    实测用户现场 `sources.json` 里的 `https://raw.githubusercontent.com/...` 在当前网络被 RST，两条路都不通 →
    这种情况必须改用「本地上传/文本粘贴」导入。
  - **⑨ 打包**：改用飞牛官方 `fnpack`（v1.2.4，`fnpack build -d <stage>`，输出 `<appname>.fpk`），
    脚本 `build-fpk.sh` 生成 `dist/xte-<ver>-x86_64.fpk` 与 `-aarch64.fpk`（app.tgz 内容一致，仅 platform 不同）。
  - **上游现状（非本软件缺陷，已用上游原始地址交叉验证）**：iFansClub 源里的央视频 VIP / 咪咕体育 / 慢直播摄像头
    大量已下线或需登录（401/403/「需登录后观看」），抽样 20 个仅 8 个可播；山西移动源抽样 20/20 可播。
- **v5.0.3：修复安装后打开白屏 + x86/ARM 架构分包**
  - **① 白屏根因**：桌面入口 `app/ui/config` 原为 `"type":"iframe"` + `"protocol":"http"`。当用户通过 **HTTPS / 域名**访问 fnOS 桌面时，浏览器的混合内容（mixed content）策略会拦截内嵌的 `http://NAS:34500` iframe，导致点开图标白屏；通过 HTTP/IP 访问则正常——故表现为"部分用户白屏"。
  - **修复**：`app/ui/config` 的 `type` 由 `iframe` 改为 `url`，点击图标在新窗口直接打开 `http://NAS:34500/`，彻底规避内嵌混合内容拦截。功能/参数/端口(34500)均不变。
  - **② 架构分包**：manifest 移除已废弃的 `arch` 字段，仅用 `platform`（`x86` | `arm`）。构建脚本 `/tmp/mkfpk.py` 参数化生成 `xte-5.0.3-x86_64.fpk`(platform=x86) 与 `xte-5.0.3-aarch64.fpk`(platform=arm)。应用为纯 JS、Node 由 fnOS 提供、无原生二进制，两个包的 `app.tgz` 完全相同，仅 manifest 的 platform 不同。
  - 判定架构：SSH 执行 `uname -m`，`x86_64`→x86 包，`aarch64`→arm 包。
- **v5.0.2：修复电视/平板/手机等非 PC 终端不能看**
  - **① 非 PC 终端不能看的根因（核心）**：v5.0.1 PC（飞牛桌面端）已不卡，但用户反馈电视盒子、平板、手机不能看。日志（log29）显示太原1会话 `prefetched` 0→24、`hit` 0→21、state 始终 playing，**但全程只有 `terminal":"Windows浏览器"`（192.168.31.1）的请求，没有任何移动/电视终端命中**。对比 v4.1.2（git `35a7457`）发现：v4.1.3 起把「观众活动窗口」`activeWindowMs` 从 **45000ms 缩短到 20000ms**、「会话空闲 TTL」`sessionTtlMs` 从 **90000ms 缩短到 30000ms**。PC 飞牛桌面端每 ~4s 轮询一次 m3u8，从不会超过 20s，所以正常；但电视盒子/平板/手机的 IPTV 播放器会**一次性缓冲多个分片、静默播放 30~60s 后才发下一个请求**，这期间 `reapSessions()` 判定 `idleMs > 20s && active<=0`，把会话误判为「观众已切走」而 `s.destroy()` 回收、清空缓冲；播放器下次取片时只能冷启动/重建，表现为非 PC 终端转圈、不能看。
  - **修复（回退对齐 v4.1.2）**：`activeWindowMs` 恢复 **45000ms**，`sessionTtlMs` 恢复 **90000ms**。启动时对旧持久化配置做迁移（即使 config.json 里存了 20000/30000，也强制抬到 45s/90s 下限），覆盖所有已安装环境。
  - 保留 v5.0 导出功能、v5.0.1 在途下载复用修复（PC 不卡）。
- **v5.0.1：紧急修复 v5.0 导致所有终端转圈 + 回退对齐 v4.1.2 稳定内核**
  - **① 修复 v5.0 致命 bug（核心，所有终端转圈的根因）**：v5.0 在 `fetchSegment` 开头加了「优先级提权」逻辑——当播放器按需请求(`prefetch=false`)命中一条「纯后台预取、尚无播放器挂载(`streamers===0`)」的在途下载时，`destroy()` 该预取上游、删除 inflight、再以高优先级(priority=10)从头重新下载。实测（log28 铁证）这会把**每个**预取分片在播放器请求时销毁，已下载的几 MB 全部丢弃：全程 `prefetched:0`、`miss` 持续增长(1→11)、`hit` 仅 1-3、`slowClient` 频繁、`state` 变 `stalled`，每片 10MB 以 ~1900KB/s 冷启动耗时 5-8s（≈分片时长），播放器每片都干等→**飞牛内置播放器、手机、电视等所有终端转圈**。对比 v4.1.2（log27）：`prefetched` 正常增长 0→3、`buffered` 稳步爬升、无 slowClient、state 始终 playing。
  - **修复方式（回退对齐 v4.1.2）**：
    1. `fetchSegment` 移除 abort/restart 提权块，恢复为 `if (existing) return existing.promise;`——播放器命中在途下载（含预取）一律复用，由 `streamSegmentToClient` 的 catch-up 补发已缓冲 chunks（这正是 v4.1.2 的正确行为，log27 中 `catchupBytes:590720/6679680` 证明补发有效）。
    2. 所有回源（播放器流 + 预取）**直接 `fetchUpstream`**，不再经 `DOWNLOAD_SCHED.submit()` 排队/抢占——调度器在单路/少量终端场景会让预取在 6 槽位逻辑中被反复抢占/中止，反而把预取饿死。同一会话内串行预取 + 在途去重(streaming Map)已足够控制带宽突发。
    3. 分片超时恢复为 v4.1.2 的 `(targetDuration*1000)||12000`（约 10s，有数据持续到达会自动重置），不再用 30s。
    4. 移除 `prefetchMaxViewers` 全局观看会话数门控（`_prefetchAllowed` 只看本会话 `hasRecentViewer()`）——该计数在某些场景会把唯一真实会话也误判为多路而关预取。大分片自适应深度(`_prefetchDepth`，4K 只预取1片)保留。
    5. `inflight` 移除 `prefetch` 标记位。
  - **② 保留 v5.0 功能**：批量栏「导出列表」改为「导出」（2 字）；「导出选中」只导出勾选频道的行为不变；导出 M3U 功能全部保留。
- **v5.0（已撤回，存在致命 bug）**：曾试图修复 PC 内置播放器转圈（误判为「优先级反转」），引入了上述 abort/restart 提权逻辑，结果导致预取被全部杀死、所有终端转圈。切勿使用 v5.0 的 fpk，升级到 v5.0.1。
- **v4.1.9：多设备同时卡顿治理 + 频道导出功能**
  - **① 全局回源并发 3→6（可配置 `maxConcurrentUpstreams`，默认 6）**：日志（log24）显示 5 设备同看（4 路 4K + 1 路 1080P）时，`maxConcurrent=3` 槽位不足，实时流排队等下载，表现为「5 个要卡会同时卡」。对比 v4.1.2（git `35a7457`）发现它**根本没有 DOWNLOAD_SCHED 调度器**，直接回源所以不卡。v4.1.9 把槽位提到 6（≥ 常见家庭并发终端数），保留播放器优先于预取的抢占逻辑。
  - **② 分片回源超时 10s→30s（`segmentUpstreamTimeoutMs`，默认 30000）**：北京卫视 4K 分片达 50-54MB，带宽争抢时单片下载 10-19s，旧硬超时（`targetDuration*1000`≈10s）会 abort 共享回源，导致同一 session 下所有客户端同时断流（log24 `fail:22`、`consecutiveFail:3/4`）。放宽到 30s 给大分片足够时间，避免误杀正常下载。
  - **③ 自适应预取（`prefetchMaxViewers`，默认 1）**：v4.1.8 放开预取后，单路流畅但多路 4K 时 54MB 大分片预取与实时流争抢带宽（log23「同时看 3 个 4K 变只能 1 个」）。v4.1.9 新增 `countActiveViewers()`：当真实观众会话 >1（多路并发）时各路**关闭预取**把带宽让给实时流；单路时积极预取。并用 EWMA `_avgSegBytes` 判断大分片（>20MB）只预取 1 片、小分片预取 3 片（`_prefetchDepth()`），每片重新评估（`_prefetchAllowed()`）。
  - **④ 频道管理页导出功能**：bulk-bar 新增「导出选中 / 导出列表 / ▾」菜单（内网代理 / 三线路合并 / 原始流地址 / 全部含已禁用）。后端 `GET /api/channels/export` 支持 `scope=all|selected|search`、`ids`、`q`、`includeDisabled`、`line=inner|ipv6|frp|all`、`raw=1`，用 `buildChannelExtinf()` 生成带 tvg-id/tvg-name/tvg-logo/group-title 的标准 M3U，`Content-Disposition: attachment` 文件名 `xte-channels-{date}-{scope}-{count}.m3u`。
- **v4.1.8：修复持续观看时频繁卡顿（预取被内存闸门饿死）**——日志（log22）显示单路 CCTV1/4K 会话正常 RSS 稳定在 638MB、每片约 10MB 回源耗时 ~5.4s（≈分片时长），但 `prefetched` 始终为 0、`miss` 持续增长、状态反复 `stalled`：播放器请求的每一片都不在缓存里，必须干等约 5s 回源，表现为频繁卡顿。根因：`_drainPrefetchQueue()` 的全局内存闸门**硬编码 600MB**，而单路 4K 会话正常就 ~638MB，导致后台预取被永久跳过。v4.1.8 将该闸门改为可配置项 `prefetchMemLimitMB`（默认 1100MB），单会话已有 96MB 字节上限（`maxCacheBytes`）兜底防 OOM，预取恢复在「播放器发完当前片之后」低优先级串行预取后续 3 片，播放器播完当前片时后续片大多已缓存、命中即零等待。注意：未采用「请求开始就并行预取」方案，因为该 4K 源回源带宽（~15Mbps）仅勉强实时，并行下载会争抢实时流带宽，反而拖慢当前片。
- **v4.1.7：stalled 假活会话自动恢复**——4K 频道在浏览器卡死时，播放器 TCP 连接未断开（`active=1`）但 mediaSeq 冻结、长时间无分片成功送达，旧 `reapSessions` 只回收 `active<=0` 的会话，导致这种「假活」会话死占内存近 18 分钟。v4.1.7 在 `reapSessions` 中新增检测：`active>0` 且 `lastSegServedAt` 距今超过 `stalledRecoverMs`（默认 60s，约 6 个分片时长）时，warn 日志后 `s.destroy({ closeClients: true })` 强制销毁会话并销毁挂死的客户端 res 连接，触发播放器自动重连重建会话。`Session.destroy` 签名改为 `destroy({ closeClients = false })`。正常播放（含 3 终端同时看 4K）不会命中。
- **v4.1.6：彻底对齐 v4.1.2「所有终端都能看」的可达性模型**——v4.1.3 起 `servePlaylist` 的分片/子清单基地址优先取「线路配置的对外地址」(`getLineBases()`)，在用户未配置 IPv6/FRP host、或实际接入 Host 与固化 `session.line` 不一致时，会把 `/proxy/ts` 指向播放器连不上的地址，导致手机/平板/TV/浏览器等终端「频道无法播放」（用户明确反馈从 v4.1.3 开始只有 PC 内置播放器能看）。v4.1.6 新增 `resolvePlaybackBase(kind, req)`：**默认一律用本次请求的 `Host`（含 `x-forwarded-proto`）**，播放器用哪个地址连上 NAS（内网 IP/FRP 公网域名/IPv6），分片就指回哪个地址；仅当线路显式配置了一个「非回环（127.0.0.1/::1/localhost）」的对外地址时才用配置（修复 FRP 网关 Host=127.0.0.1）。`/m3u/{kind}` 列表与 `servePlaylist` 统一走该函数。日志加强：`m3u8 索引返回` 新增 `base` 与 `host` 字段，直接可见分片指向哪个地址。
- **v4.1.5：修复 IPv6/FRP 标签「当前线路返回 0 个频道」**——v4.1.3/v4.1.4 对「未在后台配置对外 host」的线路返回了 200+空 m3u，导致飞牛客户端切到 IPv6/FRP 标签时拿不到任何频道（截图显示「0 个频道」）。v4.1.5 恢复 v4.1.2 行为：`/m3u/{kind}` 路由当 `bases[kind]` 为空时，**回退用本次请求的 `Host`（含 `x-forwarded-proto`）作为基地址**生成列表和分片地址。客户端用哪个地址连上 NAS（内网 IP / FRP 公网域名 / IPv6），分片就指回哪个能连上的地址，三个标签都能拿到频道；已显式配置 host 的线路仍以配置为准（最高优先级）。日志由 `被请求但线路未启用` 改为 `线路未配置，回退使用请求 Host 生成列表`。
- **v4.1.4：修复 v4.1.3 两个回归**——① **修复外网终端全部无法播放**：`servePlaylist` 生成分片/子清单 URL 时，基地址改用「该线路配置的对外基地址」(`getLineBases()`，inner=LAN IP / ipv6 / frp)，不再用请求 `Host`。经 FRP/fnOS 网关回连时 `Host=127.0.0.1`，旧版把它写进 `/proxy/ts`，手机/平板/电脑浏览器/TV 拿到的分片地址指向 127.0.0.1 根本访问不到，只有能直连内网的客户端能播；② **修复 4K 反复中断/无法观看**：移除 v4.1.3 的「持续背压 8s 即强杀上游」逻辑——它会误杀按 HLS 节奏正常消费的播放器（4K 大分片 `res.write()` 返回 false 是常态而非异常），把正在播的分片截断；改为背压时仅 `up.pause()`（内存/带宽被约束在一个缓冲内），客户端断开由 `res 'close' → removeClient` 中止上游；③ **下载调度器支持实时流抢占预取**：播放器按需流(priority=10)到来且 3 个槽位占满时，抢占一个最低优先级的运行中预取(priority=1)并销毁其上游，让出带宽，解决 PC 客户端内置播放器「隔一会卡一下」（预取占满槽位时播放器被迫排队）；被抢占的预取不计失败、不打错误日志；④ 源管理删除冗余的「本地文件」下拉（已有独立的本地上传 Tab），URL 模式下按路径前缀自动判定 local/remote。
- **v4.1.3：出口带宽争抢治理 + 源三种添加方式**——全局下载调度器 `DOWNLOAD_SCHED`（maxConcurrent=3，播放器优先于预取，记录 waitMs/globalKbps）；慢客户端 8s 中止（**v4.1.4 已移除**）；96MB 字节缓存上限；线路 `&line=` 透传；XFF 真实 IP；终端细分；会话按 lastClientAt 30s 回收；源支持远程 URL/本地上传/文本粘贴（内容落盘 `DATA_DIR/sources/`，删除时清理）；全选复选框修复。
- **v4.1.1：卡顿与 IPv6 修复**——双栈监听；未命中分片流式回源（首包即发）；索引刷新节流 3s + 序号守护（拒绝 mediaSeq 回退）+ 失败退避；预取串行队列（深度 3）防 CDN 限流；保活只刷新不预取；逐频道状态汇总日志。
- **v4.1.0**：统一「智能缓冲」模式——删除透传 / 缓存 / 直连 / 原生所有模式开关，所有播放都经 XTE 代理一条链路。
- v4.0.3：修复 direct 模式原样透传 m3u8 导致分片绕过代理的核心问题（分片/子列表/KEY 地址全部改写为走 XTE 代理）。

## 核心运行原理（务必理解）
代理链：客户端 → `/m3u/inner.m3u8`（频道列表，每频道 `/play/{id}.m3u8`，渐进式媒体频道直接给 `/proxy/ts/{id}.<ext>?url=...`）→ `/play/{id}.m3u8`（`servePlaylist`：建会话、节流刷新索引，把分片改写为 **`/proxy/ts/<sid>.ts?url=...`**，子 m3u8 改写为 **`/proxy/m3u8/<sid>.m3u8?url=...`**，EXT-X-KEY→`<sid>.key`、EXT-X-MAP→`<sid>.mp4|.ts`、EXT-X-MEDIA/I-FRAME-STREAM-INF/SESSION-KEY 的 URI 同样改写；**路径必须带扩展名**，否则 ffmpeg 系播放器拒播）→ `/proxy/ts/<sid>.ts`（`serveSegment`：按 sid 找会话；命中缓存立即回；未命中 `streamSegmentToClient` 流式回源边下边缓存；流式建连失败再 `fetchSegmentWithRetry`；彻底失败标记坏片并插 EXT-X-DISCONTINUITY，返回 204 不中断播放）。
- **智能缓冲关键机制（v4.1.1）**：① 非阻塞索引刷新（已有缓存索引立即返回旧索引，后台 refresh）；② 回源节流（同会话两次 m3u8 刷新至少间隔 `refreshMinIntervalMs=3000`，失败指数退避）；③ 序号守护（拒绝 mediaSeq 比当前小的旧清单）；④ 串行预取（`_prefQueue` 单消费者，深度 `prefetchAhead=3`）；⑤ 分片流式回源（首包即写客户端，背压 pause/resume）；⑥ 分片失败重试（segRetry=3 + 刷新索引后再试）。
- **稳定分片标识**：`segKey(url)` 取 `URL.pathname`，去掉查询串中的动态 token/时间戳/签名，让时效源的同一片能跨请求命中缓存。
- 相对地址必须用 `absUrl(u, baseUrl)` 解析成绝对地址后再改写，否则 `/proxy/ts?url=相对路径` 无法回源。
- fetchText 自动 gunzip/inflate/brotli，fetchUpstream 默认发 `Accept-Encoding: identity`。
- **IPv6/双栈**：`server.listen(PORT, '::')` 在 Linux 默认 `bindv6only=0` 下同时接受 IPv4/IPv6；回源 IPv6 字面地址在 `fetchUpstream` 去方括号并设 `family:6`。

## 内置最优参数（v4.1.3，不在 UI 暴露）
| 参数 | 值 | 说明 |
|------|----|------|
| cacheWindow | 12 | 会话内存缓冲窗口（片） |
| maxCacheBytes | 96MB | 会话内存缓冲字节上限，4K 大分片按 FIFO 淘汰防 OOM |
| prefetchAhead | 3 | 当前片之后串行预取 3 片 |
| refreshMinIntervalMs | 3000 | m3u8 回源节流最小间隔 |
| keepAliveIntervalMs | 4000 | 保活定时器周期（只刷新索引） |
| activeWindowMs | 45000 | 最近有真实观众的时间窗（v5.0.2 从20s回退到v4.1.2的45s；电视/平板缓冲30~60s才发下一请求，20s会误回收会话） |
| sessionTtlMs | 90000 | 空闲会话回收 90s（v5.0.2 从30s回退到v4.1.2的90s；启动时对旧配置强制迁移到≥90s） |
| segmentTtlMs | 45000 | 分片缓存 45s |
| segRetry | 3 | 单分片失败重试次数 |
| segRetryIntervalMs | 500 | 重试间隔 |
| prefetchMemLimitMB | 1100 | 预取全局内存闸门(MB)，超过才暂停预取（v4.1.8 从硬编码 600 提升） |
| ~~prefetchMaxViewers~~ | 已移除 | v5.0.1 移除：该全局观看会话数门控会误饿单路预取。现仅按本会话 hasRecentViewer() 判定 |
| ~~maxConcurrentUpstreams~~ | 6（已不用于分片回源） | v5.0.1 起分片回源直接 fetchUpstream，不再经 DOWNLOAD_SCHED；该值仅残留于配置/状态展示 |
| segmentUpstreamTimeoutMs | targetDuration*1000≈10s | v5.0.1 回退对齐 v4.1.2（v4.1.9 曾放宽到 30s，但绕过调度器后无需）。socket 无数据静默超时，有数据到达自动重置 |
| stalledRecoverMs | 60000 | stalled 自动恢复：有连接但超此时长无分片送达即断开重连（v4.1.7，0=关闭） |
| DOWNLOAD_SCHED | 定义保留但分片回源不再使用 | v5.0.1 起 fetchSegment 直接 fetchUpstream，调度器对象保留仅为兼容状态接口/历史代码，不再排队或抢占 |
| maxInflightMB | 64 | v5.2.2 单分片在途缓冲上限，超限中止回源（防「永不结束的分片」撑爆内存） |
| maxInflightMs | 180000 | v5.2.2 在途分片最长存活时间，超时中止 |
| inflightStallMs | 20000 | v5.2.2 在途分片「无新数据」判定阈值，`sweepInflight()` 每 5s 清扫 |
| segCacheMaxMB | 24 | v5.2.2 超过此大小的分片不写缓存、只直传；同时关闭其预取 |
| globalCacheMB | 192 | v5.2.2 跨会话分片缓存总预算（旧版只有每会话 96MB，无全局上限） |
| memSoftLimitMB | 700 | v5.2.2 内存软化线：清空闲会话缓存 + 中止停滞回源 |
| memHardLimitMB | 1300 | v5.2.2 硬线：无观众时自动退出，守护循环 3s 拉起；有观众只告警 |
| memForceLimitMB | 2600 | v5.2.2 强制线：即使有观众也重启，优先保整机 |
| memDiagIntervalMs | 300000 | v5.2.2 「内存诊断」日志周期（空闲时也写，便于对照时间线） |
| KEEP_AGENT | maxSockets=128/maxFreeSockets=32/timeout=60000 | HTTP keep-alive 连接池（v4.1.4 已移除背压 8s 强杀，改为背压 pause/resume） |


## 关键实现注意事项（踩坑记录）
- **PC 客户端内置直播播放器（飞牛桌面端 = Electron）占用电脑资源/越看越卡**：日志（log25）显示该终端（`terminal="Windows浏览器"`，UA 含 windows，Electron 内核）看 CCTV1（10MB/片，~1870KB/s）时 `slowClient:false`、`hit` 持续增长、`buffered:9`，**服务端链路完全健康**；卡顿与高资源占用发生在客户端。根因：Chromium 不原生支持 HLS，飞牛内置播放器在 Electron 渲染进程用 JS（hls.js 类库）做 TS demux + MSE 灌入，直播长时间观看时 MSE `SourceBuffer` 未及时 evict 已播段 → 渲染进程内存/GPU 内存持续增长，主线程 demux 工作挤占导致整台电脑卡顿；这是客户端实现问题，代理侧无法修复。建议用户改用系统级播放器（VLC/PotPlayer/mpv，硬解 + 原生 HLS/TS 支持）订阅 `http://<NAS内网IP>:34500/m3u/inner.m3u8`，或在飞牛客户端设置里开启/关闭硬件加速对比。服务端对该类终端**不做**列表截断/节流（会牺牲其他终端的起播与抗抖动），保持现状。
- **IPv6 回源**：`new URL('http://[v6]/...').hostname` 在 Node 中**带方括号**返回 `"[v6]"`，直接传给 `http.request({hostname})` 会触发 `getaddrinfo ENOTFOUND [v6]`。必须 `replace(/^\[|\]$/g,'')` 去括号并设置 `family:6`。见 `fetchUpstream` 的 `doReq`。
- **台标解析**：直播源 EXTINF 属性写法不统一，`parseExtinf` 必须同时兼容 `key="v"`、`key='v'`、`key=v`（无引号）三种。
- **中文域名**：用 `url.domainToASCII` 做 IDN→Punycode；保存线路 host 与所有回源 URL 均经 `toAsciiHost` 归一化，前端预览用 `toAsciiHostFE`。

## 技术栈
- **运行时**: Node.js（fpk 内由 fnOS 提供 nodejs_v18+）
- **后端**: 原生 `http`/`https`，零第三方依赖
- **前端**: 原生 HTML/CSS/JS（单页，无框架）
- **部署**: FPK（gzip USTAR tar），端口 34500（manifest service_port）

## 文件结构
```
app/server/main.js     # 全部后端：智能缓冲内核/会话缓存/预取容错/API/静态服务（单文件）
app/www/index.html     # 管理界面（仪表盘/源管理/频道/设置/日志）
app/ui/                # 桌面快捷方式图标
manifest               # FPK 元信息（version=4.1.0, service_port=34500）
ICON.PNG / ICON_256.PNG
cmd/                   # 9 个 fnOS 生命周期脚本（main 负责启动/守护/停止）
config/                # privilege, resource
```
数据目录由 `DATA_DIR`（fnOS 下为 `${TRIM_PKGVAR}/data`）注入，运行时写入：`config.json`、`sources.json`、`channels.json`。

## 构建与运行
```bash
# 本地运行（沙箱）
DEPLOY_RUN_PORT=5077 DATA_DIR=/tmp/xte-data node app/server/main.js

# 语法检查
node --check app/server/main.js

# 打包 FPK（飞牛官方 fnpack，v5.2.1 起用这个）
./build-fpk.sh     # → dist/xte-<ver>-x86_64.fpk + dist/xte-<ver>-aarch64.fpk
```
FPK 必须是 gzip 压缩 USTAR tar，magic `1f 8b 08 08`（gzip flag=FNAME），内含 `app.tgz` + `manifest` + `ICON*.PNG` + `cmd/*` + `config/*`。`app.tgz` 内文件必须在包根（server/main.js、www/...），不能多一层 app/ 目录。**下载用的 fpk 必须放在 /workspace/projects/ 根目录**（Python http.server 根是项目根，public/ 子目录会 404）。

## 核心设计

### 统一智能缓冲内核（v4.1）
- 所有播放经 XTE 代理一条链路，无模式开关；`pipeUpstream()` 仅在会话丢失/索引刷新异常时做字节级兜底。
- `SegmentSession` 按频道 URL 建立，分片本地缓存 + 后台预取 + 失败重试；`session.mode` 恒为 `'smart'`。
- 兼容所有带时效签名/鉴权的运营商源（分片经代理转发，客户端无需直连源站）。

### 缓冲子系统（SegmentSession）
- **首载预热**：首次 `servePlaylist` await 一次 refresh 后 `warmPrefetch(0)` 预拉前 N 片。
- **非阻塞刷新**：已有索引时 m3u8 请求立即返回旧索引，后台 `refresh()`，把回源延迟移出播放器关键路径。
- **保活预热**：4s 定时器刷新所有活跃会话并 `warmPrefetch(末尾 N 片)`，播放器永远拿到已回源好的列表。
- **按需预拉取**: `prefetchAhead(currentUrl)` 定位当前片在最新索引中的位置，异步续拉后 6 片；当前片不在索引（旧序号）时回退 `warmPrefetch(0)`。
- **TTL 时效**: `segmentTtlMs`=45s 过期即剔除，`get()` 读取时校验，绝不返回过期分片。
- **滑动窗口**: `cacheWindow`=24 片，超出淘汰最旧。
- **并发去重**: `fetching` Map 保证同分片只回源一次。
- **缓存 key**: `segKey()` = URL.pathname（去除查询串动态签名/token）。

### 全链路容错
- 分片失败重试 `segRetry`=4 次，间隔 `segRetryIntervalMs`=300ms。
- 重试仍失败 → `refresh()` 刷新索引拿到最新地址 → 再试 1 次。
- 彻底失败 → 加入 `badKeys`，`rewriteMediaPlaylist()` 在坏片处插 `EXT-X-DISCONTINUITY` 平滑跳过，`serveSegment` 返回 204。
- 连续失败仅记录并退避（`noteFailure`/`noteSuccess`），不切模式不清缓存，源站抖动恢复后自动归零。

### 会话生命周期
- 180s 空闲回收（`sessionTtlMs`）；m3u8/TS 请求（无论成败）均 `touch()` 重置计时。
- `active` 活跃连接计数；回收前 `isIdle()` 二次校验，有活跃连接不回收。
- 每 15s 扫描 `reapSessions()`；`destroy()` 置 `destroyed` 标志，保活定时器据此跳过。

### 日志
- 内存环形缓冲 `logBufferSize`=500，分 info/warn/error，错误自动分类：timeout/404/403/5xx/connection/parse/unknown（`classifyError()`）。
- API `/api/logs` 查看、`/api/logs/export` 导出。

## 路由与 API
| 路径 | 方法 | 说明 |
|------|------|------|
| `/m3u`、`/m3u/inner\|ipv6\|frp\|all.m3u8` | GET | 主播放列表（频道 URL 改写为 `/proxy/m3u8?url=...`） |
| `/play/{id}.m3u8` | GET | 单频道索引（建会话、非阻塞刷新、分片改写为 `/proxy/ts?sid=...`） |
| `/proxy/m3u8/<sid>.m3u8?url=`（旧 `/proxy/m3u8?url=` 仍兼容） | GET | 频道索引/嵌套多码率子 m3u8/音轨清单（继续改写） |
| `/proxy/ts/<sid>.ts?url=`（旧 `/proxy/ts?url=&sid=` 仍兼容） | GET | 分片（命中缓存秒回 / 未命中回源+预取，失败 204）；渐进式媒体直链透传 |
| `/api/channels/check` | GET/POST | 频道可用性检测：POST 启动（`{all|ids|q}`），GET 查进度（`done/ok/badIds`） |
| `/api/status` | GET | 仪表盘：version/mode=smart/频道数/会话数/内存/运行时长 |
| `/api/sessions` | GET | 会话明细与缓冲统计（hit/miss/prefetched/fail） |
| `/api/config` | GET/POST | 读写配置（仅 refreshIntervalMin 等暴露；缓冲参数内置） |
| `/api/sources` | GET/POST | 源列表/添加（远程 URL 或本地文件） |
| `/api/sources/:id` | PATCH/DELETE | 编辑/删除源 |
| `/api/sources/refresh` | POST | 刷新源（带 id 刷新单个，否则全部） |
| `/api/channels?page&size&q` | GET | 频道分页/搜索 |
| `/api/channels/:id` | PATCH | 编辑频道字段（名称/台标/分组/启用等，无 runMode） |
| `/api/logs` `/api/logs/export` | GET | 日志查看/导出 |

源自动刷新周期 `refreshIntervalMin`（默认30分钟，0=关闭）。刷新时按 URL 去重并保留用户对频道的编辑（名称/台标/分组/启用状态）。

## 端口与环境变量
- 端口读取顺序：`DEPLOY_RUN_PORT` > `TRIM_SERVICE_PORT` > `FPK_SERVICE_PORT` > `PORT` > 34500。沙箱用 DEPLOY_RUN_PORT，fnOS 用 TRIM_SERVICE_PORT。
- `DATA_DIR`：数据目录。
