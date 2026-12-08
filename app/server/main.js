// XTE-IPTV Live Proxy — v4.0.0
// 从零全量重写：默认纯透传 + 可选缓存增强
// 零处理秒开 / 按需 N+3 预拉取 / TTL 时效管理 / 全链路容错 / 120s 会话保活
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const dns = require('dns');
const { URL, domainToASCII } = require('url');
const zlib = require('zlib');

// 中文/国际化域名 -> Punycode（ASCII）。裸域名、URL 都支持。
function toAsciiHost(input) {
  let s = String(input || '').trim();
  if (!s) return s;
  // 完整 URL：用 URL 解析后对 hostname 做转码
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    try {
      const u = new URL(s);
      if (u.hostname && /[^\x00-\x7F]/.test(u.hostname)) {
        u.hostname = domainToASCII(u.hostname) || u.hostname;
      }
      return u.toString();
    } catch { /* fallthrough */ }
  }
  // 拆出 host[:port]，仅对 host 部分转码（保留端口/路径）
  const m = /^([^/:?#]+)(.*)$/.exec(s);
  if (m) {
    let host = m[1];
    const rest = m[2] || '';
    const isV6 = host.startsWith('[');
    if (isV6) return s; // IPv6 无需转码
    if (/[^\x00-\x7F]/.test(host)) {
      host = domainToASCII(host) || host;
    }
    return host + rest;
  }
  return s;
}

const APP_VERSION = '5.2.13';

// ---------------------------------------------------------------------------
// 路径与配置
// ---------------------------------------------------------------------------
const DATA_DIR = process.env.DATA_DIR || path.join(os.tmpdir(), 'xte-data');
const WWW_DIR = path.join(__dirname, '..', 'www');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// v5.2.5：包名由 xte 改为 xte-iptv（上架飞牛商店，原 appname 只有 3 位不符合 5~30 位规则）
// 新数据目录首次启动时自动接管旧目录的数据，老用户升级后源/频道/屏蔽名单/优选配置都不丢。
// 只在「新目录里一个数据文件都没有」时迁移，避免覆盖用户后来导入的内容。
// ---------------------------------------------------------------------------
const LEGACY_DATA_DIRS = String(process.env.XTE_LEGACY_DATA_DIRS || '/vol3/@appdata/xte/data')
  .split(':').filter(Boolean);
const MIGRATE_FILES = ['config.json', 'sources.json', 'channels.json', 'check.json', 'blocked.json', 'groups.json'];
let migrationNote = '';
(function migrateLegacyData() {
  try {
    const marker = path.join(DATA_DIR, '.legacy-migrated');
    if (fs.existsSync(marker)) return;
    if (MIGRATE_FILES.some((f) => fs.existsSync(path.join(DATA_DIR, f)))) return;
    for (const dir of LEGACY_DATA_DIRS) {
      if (!dir || path.resolve(dir) === path.resolve(DATA_DIR)) continue;
      if (!fs.existsSync(path.join(dir, 'channels.json')) && !fs.existsSync(path.join(dir, 'sources.json'))) continue;
      const copied = [];
      for (const f of MIGRATE_FILES) {
        const from = path.join(dir, f);
        if (!fs.existsSync(from)) continue;
        try { fs.copyFileSync(from, path.join(DATA_DIR, f)); copied.push(f); } catch (e) { /* 单个文件失败不影响其它 */ }
      }
      const legacySources = path.join(dir, 'sources');
      if (fs.existsSync(legacySources)) {
        try { fs.cpSync(legacySources, path.join(DATA_DIR, 'sources'), { recursive: true }); copied.push('sources/'); } catch (e) {}
      }
      if (!copied.length) continue;
      try { fs.writeFileSync(marker, new Date().toISOString() + ' from ' + dir + '\n'); } catch (e) {}
      migrationNote = '已从旧数据目录接管 ' + dir + '（' + copied.join(', ') + '）';
      console.log('[migrate] ' + migrationNote);
      break;
    }
  } catch (e) {
    console.log('[migrate] 旧数据迁移失败：' + e.message);
  }
})();

// 安装时由 fnOS 注入的端口（manifest service_port / TRIM_SERVICE_PORT），作为默认值
const ENV_PORT = parseInt(
  process.env.TRIM_SERVICE_PORT ||
  process.env.FPK_SERVICE_PORT ||
  process.env.DEPLOY_RUN_PORT ||
  process.env.PORT ||
  '34500',
  10
);
// 运行端口：可在「设置 → 服务端口」自定义，config.port 优先；改端口会热切换监听
let PORT = ENV_PORT;

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const CHANNELS_FILE = path.join(DATA_DIR, 'channels.json');
const SOURCES_FILE = path.join(DATA_DIR, 'sources.json');
// v5.2.3 质量检测结果（重启后仍能在频道列表里显示质量徽标）+ 已删除频道的屏蔽名单
const CHECK_FILE = path.join(DATA_DIR, 'check.json');
const BLOCKED_FILE = path.join(DATA_DIR, 'blocked.json');

const DEFAULT_CONFIG = {
  // v4.1.2 面向 8~12Mbps 高清直播（单分片约 10MB）调优。
  // 关键修复（CCTV5 卡顿根因）：
  //  - 首载时「流式回源」与「后台预取」曾同时下载同一个 10MB 分片，双倍带宽争抢使首片耗时≈分片时长，
  //    播放器首屏缓冲跟不上而停播。v4.1.2 用统一的 in-flight 登记表（streaming Map）让按需流与预取复用同一条回源连接。
  //  - 切台后旧频道的保活刷新仍在后台跑（日志中 CCTV6/4/3/2 堆积），挤占真实频道带宽。
  //    v4.1.2 用「最近观众活动窗口」门控后台刷新/预取，切走即停。
  cacheWindow: 12,                // 会话内存缓冲窗口（片）；配合字节上限，避免 4K 大分片把内存撑到 1GB+
  maxCacheBytes: 96 * 1024 * 1024,// 单会话缓存字节上限 96MB（4K 60MB/片≈1.5 片，高清 10MB≈9 片），按 FIFO 淘汰
  prefetchAhead: 3,               // 后台预取深度（片）；经全局调度器以低优先级执行，不与播放器抢带宽
  prefetchMemLimitMB: 1100,       // 预取全局内存闸门(MB)：RSS 超过此值才暂停预取；单会话已有字节上限兜底
                                  //   设过低（如旧值600MB）会让单路4K会话(正常约638MB)的预取被永久饿死，
                                  //   prefetched永远为0，播放器每片都冷启动等5s回源=频繁卡顿。
  prefetchMaxViewers: 1,          // 同时有真实观众的会话数超过此值(>1=多路并发)时，各路关闭预取，
                                  //   把出口带宽全部让给实时流。日志证实：单路4K(54MB/片)预取能消峰填谷，
                                  //   但2-3路4K并发时预取的大分片会与播放器当前片争抢带宽，触发10s超时
                                  //   中断正在播的分片，导致「上版能3路4K、这版只能1路」。单路时仍积极预取。
  refreshMinIntervalMs: 3000,     // m3u8 回源节流：同会话两次刷新至少间隔 3s
  keepAliveIntervalMs: 4000,      // 活跃会话后台保活周期
  // v5.0.2 回退对齐 v4.1.2：观众活动窗口/会话 TTL 必须足够长，覆盖电视/平板/手机播放器
  // 「先缓冲 30~60s 再播」的行为。v4.1.3~v5.0.1 曾把这两个值缩短到 20s/30s，导致非 PC
  // 终端（电视盒子、平板、部分手机 IPTV App）一次性拉取多个分片后静默播放时，会话被误判为
  // 「观众已切走」而回收、缓冲被清空，下次取片冷启动 → 表现为只有 PC（每 4s 轮询 m3u8）
  // 能看，其他终端转圈/不能看（log29 只有 Windows浏览器 请求，无任何移动/电视终端命中）。
  activeWindowMs: 45000,          // 观众活动窗口：45s 内无 m3u8/分片请求才视为已切台（v4.1.2 基准值）
  sessionTtlMs: 90000,            // 会话空闲回收 90s（v4.1.2 基准值，覆盖电视/平板长缓冲）
  stalledRecoverMs: 60000,        // stalled 自动恢复：有连接但超过此时长(ms)无分片送达即断开重连，0=关闭
  segmentTtlMs: 45000,            // 分片缓存有效期 45s
  segRetry: 3,                    // 单分片失败重试次数
  segRetryIntervalMs: 500,        // 重试间隔 500ms
  refreshIntervalMin: 30,         // 源自动刷新周期（分钟）
  logBufferSize: 800,             // 内存日志缓冲条数（v4.1.1 调大，便于排障）
  maxConcurrentUpstreams: 6,      // 全局同时回源的分片连接数上限（v4.1.9 从3提到6，支持5路终端并发不排队）
  segmentUpstreamTimeoutMs: 30000,// 分片回源 socket 无数据静默超时（v4.1.9 从≈10s放宽到30s，避免4K大分片被误杀）
  // v5.2.2 内存治理（现场：连续播放一夜后 RSS 6.3GB，而 JS 堆只有 74MB，全是堆外 Buffer）
  //  根因是几条「无界」路径：①分片 URL 实际是永不结束的流时 inflight.chunks 无上限累积；
  //  ②N 个会话各自可缓存 96MB 且没有全局预算；③active>0 但从未送达分片的「僵尸会话」
  //  永远不会被回收（旧逻辑要求 lastSegServedAt 有值），且因判定为「不可见」不打汇总日志。
  maxInflightMB: 64,              // 单个分片在途下载字节上限(MB)：超出即中止回源，防永不结束的分片/流
  maxInflightMs: 180000,          // 单个分片在途下载最长存活(ms)：超时即中止（挂死连接）
  inflightStallMs: 20000,         // 在途下载无新数据超过此时长(ms)即判定 stall 并中止
  segCacheMaxMB: 24,              // 超过此大小的分片不写缓存（4K 54MB 分片实测命中率恒为 0，只直传）
  globalCacheMB: 192,             // 全部会话分片缓存的总字节上限(MB)，超出按最久未用跨会话淘汰
  memSoftLimitMB: 700,            // RSS 软上限：超出则清空闲会话缓存 + 中止停滞回源
  memHardLimitMB: 1300,           // RSS 硬上限：超出且当前无观众时自动退出，由守护循环 3s 内拉起
  memForceLimitMB: 2600,          // 绝对上限：即使有人在看也重启，优先保护 NAS 整机
  memDiagIntervalMs: 300000,      // 内存诊断日志周期(ms)，空闲时也会记录一次
  // 多线路播放列表（对标 xTeVe，PC 客户端依赖）：
  // 内网 IPv4 默认启用（host 留空自动用本机 LAN IP）；IPv6 DDNS / FRP 中转默认关闭
  lineInner: { enabled: true, host: '', port: ENV_PORT },
  lineIpv6: { enabled: false, host: '', port: ENV_PORT },
  lineFrp: { enabled: false, host: '', port: ENV_PORT },
  // 多源优选的码率上限（v5.2.9）：同一频道有多条源时，原先「码率越高越优先」会让客户端被
  //  高码率源压死——现网 CCTV1 三条源分别是 7.7/4.3/4.0 Mbps，自动选了 7.7 Mbps，
  //  而客户端实测只能稳定消费约 5.3 Mbps，服务端 send-q 长期写满（rwnd_limited 61.6%），
  //  播放器周期性欠载 = 「隔一会卡一下」。现在改为「不超过上限的最高码率」，全部超限时取最接近的。
  //  0 = 不限制（回到旧的越高越好）。
  maxBitrateKbps: 6000,
  mergeLines: false,              // 是否生成三线路合并列表 /m3u/all.m3u8
  // 访问鉴权（v5.2.6 起默认开启 —— 飞牛商店审核要求：不得默认匿名可读直播源/配置/播放列表）
  //   - 管理界面 + /api/* 必须登录；首次启动强制设置管理员账号（未设置前除认证接口外全部拒绝）
  //   - 播放链路 /m3u /play /proxy 默认要求带访问令牌 ?k=<playToken>（电视/播放器订阅用）
  //   - 老用户从 5.2.5 及更早升级时 playAuth 首启为 'off'，避免已填好的电视订阅突然失效，
  //     界面上有开关可随时改为 'token'
  authEnabled: true,
  authUser: '',
  authPassHash: '',               // sha256(username:password:salt)，不明文存储密码
  authPassSalt: 'xte-fpk',
  playAuth: 'token',              // 'token' = 播放地址必须带 k=<playToken>；'off' = 匿名可播
  playToken: '',                  // 首启自动生成的随机令牌
};

const RAW_CONFIG = loadJson(CONFIG_FILE, null);
let config = Object.assign({}, DEFAULT_CONFIG, RAW_CONFIG || {});
let playAuthUpgraded = false;
if (RAW_CONFIG && typeof RAW_CONFIG.playAuth !== 'string') {
  // 从 5.2.5 及更早版本升级：用户电视/播放器里填的是不带令牌的老地址，
  // 直接切成 token 模式会让所有终端瞬间失效。首次升级保持匿名可播，界面提示可开启。
  config.playAuth = 'off';
  playAuthUpgraded = true;
}
if (!config.playToken) config.playToken = crypto.randomBytes(12).toString('hex');
normalizeConfigLines(config);

// v5.0.2 关键迁移：activeWindowMs / sessionTtlMs 在 v4.1.3~v5.0.1 曾被缩短到 20s/30s，
// 会让电视/平板/手机（缓冲 30~60s 后才发下一个请求）的会话被误回收。即使旧配置文件里
// 持久化了这两个过小的值，也强制抬到 v4.1.2 的安全下限，保证非 PC 终端能看。
// v5.2.6：首次生成的播放访问令牌要落盘，重启后老地址才不会失效
try { saveJson(CONFIG_FILE, config); } catch (e) { console.log('[config] 写入失败 ' + e.message); }
if (!config.activeWindowMs || config.activeWindowMs < 45000) config.activeWindowMs = 45000;
// 线路端口跟随：只改「原本等于安装端口/旧监听端口」的线路，用户显式配置的其它端口保持不动
function followLinePorts(candidates, toPort) {
  for (const k of ['lineInner', 'lineIpv6', 'lineFrp']) {
    const ln = config[k];
    if (ln && candidates.includes(parseInt(ln.port, 10))) ln.port = toPort;
  }
}

// 自定义服务端口（v5.2.7）：config.port 优先于安装端口；线路里沿用安装端口的自动跟随
if (Number.isInteger(config.port) && config.port >= 1 && config.port <= 65535) {
  if (config.port !== ENV_PORT) {
    PORT = config.port;
    followLinePorts([ENV_PORT], PORT);
  }
} else if (config.port !== undefined) {
  delete config.port;
}
if (!config.sessionTtlMs || config.sessionTtlMs < 90000) config.sessionTtlMs = 90000;

// 内存日志缓冲
const logs = [];
// 全局分片缓存账本（跨会话）：旧版每个会话各自可缓存 96MB，N 个会话叠加没有任何上限，
// 是 RSS 长到数 GB 的主因之一。所有 put/evict/destroy 都同步维护这个总量。
const CACHE_STATE = { bytes: 0 };
function log(level, msg, extra) {
  const entry = {
    t: Date.now(),
    level,
    msg,
    extra: extra || undefined,
  };
  logs.push(entry);
  if (logs.length > config.logBufferSize) logs.shift();
  const line = `[${new Date(entry.t).toISOString()}] ${level.toUpperCase()} ${msg}` +
    (extra ? ' ' + safeStringify(extra) : '');
  if (level === 'error') console.error(line);
  else console.log(line);
}

if (migrationNote) log('info', migrationNote);
function safeStringify(o) {
  try { return JSON.stringify(o); } catch { return '[unserializable]'; }
}

function loadJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : fallback;
  } catch {
    return fallback;
  }
}
function saveJson(file, data) {
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } catch (e) {
    log('error', '保存数据失败: ' + file + ' ' + e.message);
  }
}

// ---------------------------------------------------------------------------
// 全局回源下载调度器（v4.1.2 卡顿核心修复）
//   根因：日志显示多个会话同时从源站下载（CCTV1 10MB + 北京卫视4K 60MB/片 等），
//   并发占满 NAS 出口带宽（约 20~24Mbps），导致正常观看的频道每片要等 4~5 秒，
//   命中率掉到 10% 以下、持续转圈。
//   策略：
//     1) 全局限流：最多 maxConcurrent 个分片同时回源，其余按优先级排队。
//        v4.1.9：从 3 提到 6——实测 5 路终端(4×4K+1×1080P)同时观看时，每路 4K 大分片
//        (54MB)要占一个槽位下载 10-30s，3 个槽位根本不够，其余流全部排队等槽位，
//        表现为「5 个设备周期性同时卡」。提到 6 保证每路实时流都有独立回源连接；
//        配合多路并发关闭预取 + 背压 pause/resume，不会打爆出口或内存。
//     2) 优先级：播放器「正在等」的按需流优先于后台预取，预取只在有余量时执行。
//     3) 慢客户端保护：播放器持续读不动时暂停上游，不把大分片堆进内存空占带宽。
//     4) 全局可观测：记录活跃下载数/总吞吐/排队长度，写入日志与 /api/status。
// ---------------------------------------------------------------------------
const DOWNLOAD_SCHED = {
  maxConcurrent: (config.maxConcurrentUpstreams > 0 ? config.maxConcurrentUpstreams : 6),
  active: 0,
  queue: [],
  running: [],   // {job, done, abort} 正在执行的任务
  bytesWindow: 0,
  windowStartedAt: Date.now(),
  history: [],
  schedule() {
    while (this.active < this.maxConcurrent && this.queue.length) {
      let best = 0;
      for (let i = 1; i < this.queue.length; i++) {
        if (this.queue[i].priority > this.queue[best].priority) best = i;
      }
      const job = this.queue.splice(best, 1)[0];
      this.active++;
      let doneCalled = false;
      const slot = { job, abort: null };
      const done = () => {
        if (doneCalled) return;
        doneCalled = true;
        this.active--;
        const idx = this.running.indexOf(slot);
        if (idx >= 0) this.running.splice(idx, 1);
        setImmediate(() => this.schedule());
      };
      this.running.push(slot);
      // runner 可接收一个 abortSignal（{aborted}），被抢占时置 aborted=true，
      // fetchSegment 的预取分支据此中止上游、让出带宽给播放器实时流。
      const abortSignal = { aborted: false };
      slot.abort = () => { abortSignal.aborted = true; };
      job.abortSignal = abortSignal;
      Promise.resolve().then(() => job.runner(abortSignal)).then(
        (v) => { done(); job.resolve(v); },
        (e) => { done(); job.reject(e); }
      );
    }
  },
  submit(priority, runner) {
    return new Promise((resolve, reject) => {
      const job = { priority, runner, resolve, reject, abortSignal: null };
      this.queue.push(job);
      // 高优先级（播放器实时流 priority>=10）到来且槽位占满时，抢占一个正在运行的
      // 最低优先级任务（通常是后台预取 priority=1），让播放器首片/下一片立刻获得带宽，
      // 避免「隔一会卡一下」——预取占满 3 个槽位时播放器被迫排队等待。
      if (priority >= 10 && this.active >= this.maxConcurrent) {
        let victim = null;
        for (const r of this.running) {
          if (r.job.priority < priority && (!victim || r.job.priority < victim.job.priority)) {
            victim = r;
          }
        }
        if (victim) {
          try { victim.abort && victim.abort(); } catch {}
        }
      }
      this.schedule();
    });
  },
  recordBytes(n, durationMs) {
    this.bytesWindow += n;
    this.history.push({ bytes: n, ms: durationMs, at: Date.now() });
    if (this.history.length > 80) this.history.shift();
  },
  kbps() {
    const now = Date.now();
    const recent = this.history.filter((h) => now - h.at < 15000 && h.ms > 0);
    if (!recent.length) return 0;
    const bytes = recent.reduce((s, h) => s + h.bytes, 0);
    const span = Math.max(1000, now - recent[0].at);
    return Math.round(bytes / 1024 / (span / 1000));
  },
  queued() { return this.queue.length; },
  activeCount() { return this.active; },
};

// ---------------------------------------------------------------------------
// 数据模型
// ---------------------------------------------------------------------------
// sources: [{ id, name, url, type:'remote'|'local', enabled, autoRefresh, lastRefreshAt, channelCount, error }]
let sources = loadJson(SOURCES_FILE, []);
// channels: [{ id, name, tvgId, logo, group, url, sourceId, enabled }]
let channels = loadJson(CHANNELS_FILE, []);

function persistSources() { saveJson(SOURCES_FILE, sources); }
function persistChannels() { saveJson(CHANNELS_FILE, channels); }
function persistConfig() { saveJson(CONFIG_FILE, config); }

// ---------------------------------------------------------------------------
// v5.2.3 已删除频道的「墓碑」名单
//   问题：频道由源刷新重建，直接删掉 channels.json 里的条目，下一次自动刷新
//   （默认每 30 分钟）就会把它按源里的原样重新拉回来，「删除失效频道」等于没删。
//   做法：删除时把原始 url 记进 blocked.json，refreshSource 重建时跳过这些地址。
//   用户可在「源管理」页恢复（恢复后立即重新解析对应源）。
// ---------------------------------------------------------------------------
let blockedChannels = loadJson(BLOCKED_FILE, []);
if (!Array.isArray(blockedChannels)) blockedChannels = [];
function persistBlocked() { saveJson(BLOCKED_FILE, blockedChannels); }
function blockedUrlSet() {
  const set = new Set();
  for (const b of blockedChannels) { if (b && b.url) set.add(b.url); }
  return set;
}
function addBlockedChannels(list) {
  const have = blockedUrlSet();
  let added = 0;
  for (const c of list) {
    const url = String((c && c.url) || '').trim();
    if (!url || have.has(url)) continue;
    have.add(url);
    blockedChannels.push({ url, name: c.name || '', sourceId: c.sourceId || '', at: Date.now() });
    added++;
  }
  // 上限保护：只保留最近 20000 条，避免长年累积把 blocked.json 撑大
  if (blockedChannels.length > 20000) blockedChannels = blockedChannels.slice(-20000);
  if (added) {
    persistBlocked();
    log('info', '频道加入屏蔽名单（源刷新不再恢复）', { added, total: blockedChannels.length });
  }
  return added;
}

// ---------------------------------------------------------------------------
// v5.1 管理后台认证（用户名/密码 + 会话 token）
// ---------------------------------------------------------------------------
function hashPass(user, pass) {
  return crypto.createHash('sha256').update(String(user) + ':' + String(pass) + ':' + (config.authPassSalt || 'xte-fpk')).digest('hex');
}
// 内存会话表：token -> 过期时间戳（7 天）
const AUTH_SESSIONS = new Map();
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
function createSession() {
  const token = crypto.randomBytes(24).toString('hex');
  AUTH_SESSIONS.set(token, Date.now() + SESSION_TTL_MS);
  return token;
}
function validSession(token) {
  if (!token) return false;
  const exp = AUTH_SESSIONS.get(token);
  if (!exp) return false;
  if (Date.now() > exp) { AUTH_SESSIONS.delete(token); return false; }
  return true;
}
// 读取请求 Cookie 中的指定值
function getCookie(req, name) {
  const cookie = req.headers['cookie'] || '';
  const m = new RegExp('(?:^|;\\s*)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]*)').exec(cookie);
  return m ? decodeURIComponent(m[1]) : '';
}
// 下发/清除会话 Cookie（HttpOnly；同源 HTTP 访问 NAS，不加 Secure 以免 HTTP 下不下发）
function setAuthCookie(res, token) {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  if (token) {
    res.setHeader('Set-Cookie',
      'xte_token=' + encodeURIComponent(token) + '; Path=/; Max-Age=' + maxAge + '; HttpOnly; SameSite=Lax');
  } else {
    res.setHeader('Set-Cookie', 'xte_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
  }
}
// 从请求提取会话 token（Cookie / Authorization: Bearer / x-auth-token / ?auth=）
function getRequestToken(req, parsed) {
  const auth = req.headers['authorization'] || '';
  const m = /Bearer\s+(\S+)/i.exec(auth);
  return getCookie(req, 'xte_token') || (m && m[1]) || req.headers['x-auth-token'] ||
    (parsed && parsed.query && parsed.query.auth) || '';
}
function isAuthenticated(req, parsed) {
  if (!config.authEnabled) return true;          // 未启用认证一律放行
  if (validSession(getRequestToken(req, parsed))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// v5.2.6 播放链路鉴权
//   商店审核要求「不得默认匿名读取直播源/频道/配置并获取播放列表」。
//   做法：① 管理后台与 /api/* 必须登录，且首次启动强制设置管理员账号；
//        ② 播放列表/分片地址带一次性生成、可随时重置的访问令牌 ?k=<playToken>；
//        ③ 同时接受 HTTP Basic（管理员账号）与已登录会话，方便各类播放器；
//        ④ 老用户升级默认 'off'，不打断已经在用的电视订阅。
// ---------------------------------------------------------------------------
// 哈希格式：sha256 hex（64 位）。若配置文件被手改成别的东西（或将来换了算法），
// 旧哈希永远算不出来 → 用户再也登不进去（只能手改 config.json）。
// 这种情况按「需要初始化」处理：页面回到初始化流程，可重新设置账号。
function hashLooksValid(h) {
  return typeof h === 'string' && /^[0-9a-f]{64}$/i.test(h);
}
function setupRequired() {
  if (!config.authPassHash) return true;
  if (!hashLooksValid(config.authPassHash)) {
    if (!setupRequired._warned) {
      setupRequired._warned = true;
      log('warn', '管理员密码哈希格式异常，已回到初始化流程（可直接重设账号）',
        { hashLen: String(config.authPassHash).length });
    }
    return true;
  }
  return false;
}
function playAuthRequired() { return config.playAuth !== 'off'; }
// 给播放地址追加访问令牌（已含 ? 的用 & 连接；未开启鉴权时原样返回）
function withPlayKey(u) {
  if (!playAuthRequired() || !config.playToken) return u;
  const s = String(u || '');
  if (!s || s.indexOf('k=') >= 0) return s;
  return s + (s.indexOf('?') >= 0 ? '&' : '?') + 'k=' + encodeURIComponent(config.playToken);
}
// 解析 Authorization: Basic base64(user:pass)
function basicAuthCred(req) {
  const auth = String(req.headers['authorization'] || '');
  const m = /^\s*Basic\s+(\S+)/i.exec(auth);
  if (!m) return null;
  try {
    const raw = Buffer.from(m[1], 'base64').toString('utf8');
    const i = raw.indexOf(':');
    if (i < 0) return null;
    return { user: raw.slice(0, i), pass: raw.slice(i + 1) };
  } catch (e) { return null; }
}
function checkPlayAccess(req, parsed) {
  if (!playAuthRequired()) return true;
  const q = (parsed && parsed.query) || {};
  if (q.k && config.playToken && String(q.k) === String(config.playToken)) return true;
  if (validSession(getRequestToken(req, parsed))) return true;   // 浏览器已登录后台
  const cred = basicAuthCred(req);
  if (cred && config.authPassHash && cred.user === config.authUser &&
      hashPass(cred.user, cred.pass) === config.authPassHash) return true;
  return false;
}
// 播放请求未通过鉴权：401 + WWW-Authenticate，让播放器自己弹账号密码输入框
function sendPlayDenied(req, res) {
  const q = (req.headers.host || '') ? '?k=<访问令牌>' : '';
  res.writeHead(401, {
    'Content-Type': 'text/plain; charset=utf-8',
    'WWW-Authenticate': 'Basic realm="XTE-IPTV", charset="UTF-8"',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
  });
  res.end('# XTE-IPTV: 访问需要授权\n' +
    '# 方式一：在播放地址后加访问令牌（登录后台首页可复制完整地址）\n' +
    '#   例如 http://<NAS地址>:' + PORT + '/m3u/inner.m3u8' + q + '\n' +
    '# 方式二：用管理员账号做 HTTP Basic 认证（多数播放器支持 http://用户:密码@NAS:端口/m3u/inner.m3u8）\n');
}
// 登录暴力破解限速：同一 IP 60s 内失败 5 次即暂时拒绝
const LOGIN_FAILS = new Map();
function loginBlocked(ip) {
  const rec = LOGIN_FAILS.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.at > 60000) { LOGIN_FAILS.delete(ip); return false; }
  return rec.n >= 5;
}
function noteLoginFail(ip) {
  const rec = LOGIN_FAILS.get(ip);
  if (!rec || Date.now() - rec.at > 60000) LOGIN_FAILS.set(ip, { n: 1, at: Date.now() });
  else { rec.n++; rec.at = Date.now(); }
}

// ---------------------------------------------------------------------------
// 多线路网络工具
// ---------------------------------------------------------------------------
// 探测本机 LAN IP（用于「内网线路」未显式填 host 时生成对外地址）。
// v5.2.1 关键修复：旧实现取「最后一个私网 IPv4」，在跑着 Docker 的飞牛 NAS 上会拿到
// docker0 的 172.17.0.1（甚至 br-xxxx 网桥），于是 /m3u/inner.m3u8 里的频道地址全变成
// 172.17.0.1 —— 同一局域网的电视/盒子/手机根本连不上，表现就是「导入源后电视直播看不了」。
// 现在改为：① 优先取「默认路由所在网卡」的地址（真正上网/局域网的那块网卡）；
//          ② 跳过 docker0/br-/veth/tailscale/zt/tun 等虚拟网卡；
//          ③ 支持环境变量 XTE_LAN_IP 手工指定；④ 结果缓存 60s。
let lanIpCache = { ip: '', at: 0 };
// v5.2.9：本机有没有「可用的公网 IPv6」。运营商源（如山西移动）会大量 302 到
// 2409:8087:... 这类 IPv6 边缘节点；飞牛 NAS 若只有 ULA(fd..)/链路本地(fe80)，跟着跳
// 必然 ENETUNREACH（现网 1 小时 176 次分片失败、451 次索引刷新失败），每片白等一轮。
// 检测结果缓存 60s，避免每个请求都遍历网卡。
let _v6Cache = { at: 0, ok: false };
function hasGlobalIPv6() {
  const now = Date.now();
  if (now - _v6Cache.at < 60000) return _v6Cache.ok;
  let ok = false;
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      if (/^(lo|docker|br-|veth|virbr|vmnet|tun|tap|tailscale|zt|utun|wg|dummy)/i.test(name)) continue;
      for (const a of ifs[name] || []) {
        if (a.internal) continue;
        const ip = String(a.address || '');
        if (!ip.includes(':')) continue;                       // 只看 IPv6
        if (/^(fe80|fd[0-9a-f]{2}|fc[0-9a-f]{2})/i.test(ip)) continue;  // 链路本地 / ULA 不算
        ok = true; break;
      }
      if (ok) break;
    }
  } catch (e) { ok = false; }
  _v6Cache = { at: now, ok };
  return ok;
}
function detectLanIp() {
  const forced = String(process.env.XTE_LAN_IP || '').trim();
  if (forced) return forced;
  if (lanIpCache.ip && Date.now() - lanIpCache.at < 60000) return lanIpCache.ip;

  const isVirtual = (name) => /^(docker|br-|veth|virbr|vmnet|tun|tap|tailscale|zt|utun|wg|dummy|lo)/i.test(name);
  const rank = (ip) => {
    if (/^192\.168\./.test(ip)) return 0;
    if (/^10\./.test(ip)) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return 6; // CGNAT/Tailscale
    if (/^169\.254\./.test(ip)) return 8;                              // link-local
    return 4;                                                          // 公网
  };

  try {
    const ifaces = os.networkInterfaces();
    const pick = (filterFn) => {
      const cands = [];
      for (const name of Object.keys(ifaces)) {
        if (filterFn && !filterFn(name)) continue;
        const virt = isVirtual(name);
        for (const ni of ifaces[name] || []) {
          if (ni.family !== 'IPv4' || ni.internal) continue;
          // 虚拟网卡只在没有任何候选时兜底，且排到最后
          cands.push({ ip: ni.address, score: (virt ? 100 : 0) + rank(ni.address) });
        }
      }
      cands.sort((a, b) => a.score - b.score);
      return cands.length ? cands[0].ip : '';
    };

    // ① 默认路由网卡（Linux /proc/net/route：Destination=00000000 且 metric 最小）
    let defaultIface = '';
    try {
      const rows = fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1);
      let best = null;
      for (const row of rows) {
        const f = row.split(/\s+/);
        if (f[1] !== '00000000') continue;
        const metric = parseInt(f[6], 10) || 0;
        if (!best || metric < best.metric) best = { iface: f[0], metric };
      }
      if (best) defaultIface = best.iface;
    } catch {}
    if (defaultIface) {
      const ip = pick((n) => n === defaultIface);
      if (ip) { lanIpCache = { ip, at: Date.now() }; return ip; }
    }
    // ② 物理网卡里挑私网 IPv4 ③ 实在没有就用任意 IPv4
    const ip = pick((n) => !isVirtual(n)) || pick();
    lanIpCache = { ip: ip || '127.0.0.1', at: Date.now() };
    return lanIpCache.ip;
  } catch { return '127.0.0.1'; }
}

function defaultLine() { return { enabled: false, host: '', port: PORT }; }

function normalizeLine(l, { allowEmptyHost = false, optionalPort = false } = {}) {
  const o = l && typeof l === 'object' ? l : {};
  const host = toAsciiHost(String(o.host || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, ''));
  const port = parseInt(o.port, 10);
  // 内网线路允许 host 为空（自动用 LAN IP）；其余线路必须有 host 才视为启用
  const enabled = allowEmptyHost ? (o.enabled !== false) : (o.enabled === true && !!host);
  // FRP 端口由服务商映射给出：可能在 host 中自带，也可能单独填。
  // optionalPort 时保留 0（表示未单独提供），由 lineBase 结合 host 自带端口决定；缺失则该线路不生效。
  const validPort = port > 0 && port < 65536 ? port : (optionalPort ? 0 : PORT);
  return { enabled, host, port: validPort };
}

// 规整化用户输入的 host[:port] / URL，返回 { host, port }
// 若 host 自带端口（FRP 场景）则优先用自带端口，避免双端口 bug
function parseHostPort(raw, fallbackPort) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (!/^\[/.test(s) && /:.*:/.test(s) && !/^https?:\/\//i.test(s)) s = '[' + s + ']';
  if (!/^[a-z]+:\/\//i.test(s)) s = 'http://' + s;
  let u;
  try { u = new URL(s); } catch {
    const m = /^\[?([0-9a-fA-F:]+)\]?:(\d+)$/.exec(String(raw).trim());
    if (m) return { host: m[1], port: parseInt(m[2], 10) };
    const m2 = /^([^:/?#]+):(\d+)$/.exec(String(raw).trim());
    if (m2) return { host: m2[1], port: parseInt(m2[2], 10) };
    let h = String(raw).trim().replace(/[/?#].*$/, '');
    if (/^[0-9a-fA-F:]+$/.test(h) && h.includes(':')) h = '[' + h + ']';
    return { host: h, port: fallbackPort || 0 };
  }
  let host = u.hostname.replace(/^\[|\]$/g, '');
  const port = u.port ? parseInt(u.port, 10) : (fallbackPort || 0);
  if (!host) return null;
  if (host.includes(':') && !host.startsWith('[')) host = '[' + host + ']';
  return { host, port };
}

// 解析一条线路配置为「不含路径、http:// 开头」的基地址
function lineBase(line, kind) {
  if (!line || line.enabled === false) return '';
  // fallbackPort：0 表示「未提供则线路无效」（FRP 服务商端口必须显式给出）
  const fallbackPort = (kind === 'frp') ? (line.port || 0) : (line.port || PORT);
  if (kind === 'inner') {
    const raw = String(line.host || '').trim();
    if (!raw) {
      const p = fallbackPort || PORT;
      return `http://${detectLanIp()}:${p}`;
    }
    const hp = parseHostPort(raw, fallbackPort || PORT);
    if (!hp || !hp.port) return '';
    return `http://${hp.host}:${hp.port}`;
  }
  if (!line.host) return '';
  const hp = parseHostPort(String(line.host).trim(), fallbackPort);
  if (!hp || !hp.port) return ''; // FRP：服务商端口必须可确定（自带或单独填）
  return `http://${hp.host}:${hp.port}`;
}

function buildChannelExtinf(ch) {
  const meta = ['-1'];
  if (ch.group) meta.push('group-title="' + ch.group.replace(/"/g, '') + '"');
  if (ch.tvgId) meta.push('tvg-id="' + ch.tvgId.replace(/"/g, '') + '"');
  if (ch.logo) meta.push('tvg-logo="' + ch.logo.replace(/"/g, '') + '"');
  const name = ch.name || ch.url;
  meta.push('tvg-name="' + name.replace(/"/g, '') + '"');
  return '#EXTINF:' + meta.join(' ') + ',' + name;
}

// 渐进式媒体（mp4/flv/mkv/…）：不是 HLS，按 m3u8 去请求必然解析失败。
// v5.2.1：这类频道在播放列表里直接给「代理直链」，播放器能像普通视频一样播。
const PROGRESSIVE_RE = /\.(mp4|m4v|mkv|mov|flv|avi|webm|mp3|aac|m4a|wav|ogg|mpg|mpeg|ts)(\?|$)/i;
function isProgressiveMedia(u) {
  const s = String(u || '');
  if (!s || /\.m3u8?(\?|$)/i.test(s)) return false;
  return PROGRESSIVE_RE.test(s);
}
function progressiveExt(u) {
  const m = /\.(mp4|m4v|mkv|mov|flv|avi|webm|mp3|aac|m4a|wav|ogg|mpg|mpeg|ts)(\?|$)/i.exec(String(u || ''));
  return m ? '.' + m[1].toLowerCase() : '.mp4';
}

// 频道在播放列表里的条目地址：
//  - HLS 频道   → /play/{id}.m3u8（索引/分片全部经代理 + 缓冲内核）
//  - 渐进式媒体 → /proxy/ts/{id}.<ext>?url=...（直接透传，播放器拿到媒体本体）
// 注：两处路径都以合法扩展名结尾，兼容 ffmpeg 系播放器的扩展名检查。
function channelPlayUrl(base, ch, line) {
  if (isProgressiveMedia(ch.url)) {
    return withPlayKey(base + '/proxy/ts/' + encodeURIComponent(ch.id) + progressiveExt(ch.url) +
      '?url=' + encodeURIComponent(ch.url) + (line ? '&line=' + encodeURIComponent(line) : ''));
  }
  return withPlayKey(base + '/play/' + encodeURIComponent(ch.id) + '.m3u8' +
    (line ? '?line=' + encodeURIComponent(line) : ''));
}

// 单线路播放列表：每频道一个播放地址（HLS 走 /play，渐进式媒体走 /proxy/ts）
function buildLinePlaylist(base, list, line, allowAll) {
  const lines = ['#EXTM3U', '#PLAYLIST:XTE-IPTV'];
  let skipped = 0;
  // v5.2.4：同名多源只输出当前最优的那一个（?multi=all 可关闭去重）
  for (const ch of dedupeChannels(list, allowAll)) {
    if (ch.enabled === false) { skipped++; continue; }
    lines.push(buildChannelExtinf(ch));
    lines.push(channelPlayUrl(base, ch, line));
  }
  return { text: lines.join('\n') + '\n', skipped };
}

// 三线路合并列表：每频道三条线路地址，标注 [内网]/[IPv6]/[FRP]
function buildMergedPlaylist(bases, list, allowAll) {
  const lines = ['#EXTM3U', '#PLAYLIST:XTE-IPTV-ALL'];
  const labels = { inner: '内网', ipv6: 'IPv6', frp: 'FRP' };
  for (const ch of dedupeChannels(list, allowAll)) {
    if (ch.enabled === false) continue;
    for (const kind of ['inner', 'ipv6', 'frp']) {
      const base = bases[kind]; if (!base) continue;
      const name = ch.name || ch.url;
      const meta = ['-1'];
      if (ch.group) meta.push('group-title="' + ch.group.replace(/"/g, '') + '"');
      if (ch.tvgId) meta.push('tvg-id="' + ch.tvgId.replace(/"/g, '') + '"');
      if (ch.logo) meta.push('tvg-logo="' + ch.logo.replace(/"/g, '') + '"');
      meta.push('tvg-name="' + name.replace(/"/g, '') + ' [' + labels[kind] + ']"');
      lines.push('#EXTINF:' + meta.join(' ') + ',' + name + ' [' + labels[kind] + ']');
      lines.push(channelPlayUrl(base, ch, kind));
    }
  }
  return lines.join('\n') + '\n';
}

// 规整化 config 中的线路字段（加载后调用一次）
function normalizeConfigLines(cfg) {
  cfg.lineInner = normalizeLine(
    Object.assign({}, DEFAULT_CONFIG.lineInner, cfg.lineInner || {}),
    { allowEmptyHost: true }
  );
  cfg.lineIpv6 = normalizeLine(Object.assign({}, defaultLine(), cfg.lineIpv6 || {}));
  cfg.lineFrp = normalizeLine(Object.assign({}, defaultLine(), cfg.lineFrp || {}), { optionalPort: true });
  cfg.mergeLines = cfg.mergeLines === true;
}

function getLineBases() {
  return {
    inner: lineBase(config.lineInner, 'inner'),
    ipv6: lineBase(config.lineIpv6, 'ipv6'),
    frp: lineBase(config.lineFrp, 'frp'),
  };
}

// 解析播放列表/分片对外基地址。对齐 v4.1.2「所有终端都能看」的关键行为：
// 播放器用哪个 Host 连上 XTE（内网 IP / FRP 公网域名 / IPv6），分片就指回哪个 Host。
//
// 规则：
// 1) 线路显式配置了 host（bases[kind]）时优先用配置——这是用户明确声明的对外地址；
// 2) 否则用本次请求的 Host（含 x-forwarded-proto），保证经任意网关/反代回连都可达；
// 3) 例外：若配置地址指向 127.0.0.1/localhost（FRP 经 fnOS 网关回连时常见），
//    它对外部播放器不可达，此时也回退到请求 Host，避免「只有直连内网的客户端能播」。
// 由请求头推导「客户端实际连上的地址」（含反向代理的 x-forwarded-host/proto）
function requestBase(req) {
  const h = (req && req.headers) || {};
  const fwdHost = String(h['x-forwarded-host'] || '').split(',')[0].trim();
  const host = fwdHost || String(h.host || '').trim() || ('localhost:' + PORT);
  const proto = String(h['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
  return proto + '://' + host;
}

// 地址是否指向「本机回环」（这种地址写进播放列表，别的终端一定连不上）
function isLoopbackUrl(base) {
  try {
    const u = new URL(base);
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === '::1' || h === 'localhost' || h === '0.0.0.0' || h === '';
  } catch { return true; }
}

function resolvePlaybackBase(kind, req) {
  const k = kind ? String(kind).toLowerCase() : '';
  const bases = getLineBases();
  const configured = k ? bases[k] : '';
  const reqBase = requestBase(req);
  // v5.2.1：「内网线路」未显式填 host 时，优先用「客户端这次实际连上的 Host」。
  // 播放器能用这个地址连到 XTE，就一定能用同一个地址拉分片（电视盒子/手机/Tailscale 均如此），
  // 比猜本机 LAN IP 可靠得多；只有请求本身就是回环地址（本机自测/网关改写）才回落探测值。
  const autoInner = (k === 'inner') && !String((config.lineInner && config.lineInner.host) || '').trim();
  if (autoInner && !isLoopbackUrl(reqBase)) return reqBase;
  if (configured) {
    if (isLoopbackUrl(configured)) return reqBase; // 配置的是回环地址，外部不可达，改用请求 Host
    return configured;
  }
  return reqBase;
}

// ---------------------------------------------------------------------------
// HTTP 工具：回源（直连源站，零加工）
// ---------------------------------------------------------------------------
// 跨网/外网访问：足够大的连接池复用 TCP+TLS，避免每片重新握手造成卡顿
const KEEP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 32, timeout: 60000 });
const KEEP_AGENT_S = new https.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 32, timeout: 60000, rejectUnauthorized: false });

const REDIRECT_LIMIT = 5;

// 回源网络日志节流：同一 host 在 netLogThrottleMs 内只记录一次，避免高频分片刷屏。
const netLogThrottleMs = 15000;
const lastNetLog = new Map();
function netLog(level, msg, extra, force) {
  const host = extra && extra.host;
  const now = Date.now();
  const key = msg + '|' + (host || '');
  if (!force && host) {
    const last = lastNetLog.get(key) || 0;
    if (now - last < netLogThrottleMs) return;
  }
  lastNetLog.set(key, now);
  log(level, msg, extra);
}

// 从 URL 中取 host:port 用于日志（脱敏查询串）
function hostLabel(u) {
  try {
    const x = (u instanceof URL) ? u : new URL(u);
    return x.port ? x.hostname + ':' + x.port : x.hostname;
  } catch { return String(u); }
}

function fetchUpstream(targetUrl, { headers, timeoutMs, method } = {}) {
  // 中文域名自动 Punycode 转码  targetUrl = toAsciiHost(targetUrl);
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { return reject(e); }
    // lib/agent 必须按「当前这一跳」的协议选，不能按最初的 URL 选：
    // http→https 的重定向非常常见（运营商源 301 到 https），用 http 模块请求 https 会抛
    // ERR_INVALID_PROTOCOL（且发生在回调里 → promise 既不 resolve 也不 reject，请求挂到超时）。
    const reqHeaders = Object.assign({
      'User-Agent': 'Mozilla/5.0 (XTE-IPTV/4.0; +native-hls)',
      'Accept': '*/*',
      // XTE 需要解析/改写 m3u8 文本，强制上游返回未压缩内容（分片走 pipeUpstream 透传不受影响）
      'Accept-Encoding': 'identity',
    }, headers || {});
    delete reqHeaders.host;
    delete reqHeaders.Host;

    let v6Skips = 0;
    const doReq = (urlStr, redirsLeft, forceFamily) => {
      let u;
      try { u = new URL(urlStr); } catch (e) { return reject(e); }
      // IPv6 字面地址：URL.hostname 已去方括号，显式 family:6 避免 getaddrinfo 把它当域名
      let hostname = u.hostname;
      const isV6 = hostname.includes(':') || /^\[.*\]$/.test(hostname);
      if (isV6) hostname = hostname.replace(/^\[|\]$/g, '');
      const lib = u.protocol === 'https:' ? https : http;
      const agent = u.protocol === 'https:' ? KEEP_AGENT_S : KEEP_AGENT;
      const reqOpts = {
        method: method || 'GET',
        protocol: u.protocol,
        hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        headers: reqHeaders,
        agent,
        timeout: timeoutMs || 10000,
        lookup: (host, opts, cb) => {
          // 网络环境感知：记录源站 DNS 解析耗时与解析到的边缘 IP，
          // 多 CDN 节点返回不同边缘时可从日志判断是否因节点漂移导致序号回退/404。
          const dns0 = Date.now();
          dns.lookup(host, opts, (err, address, family) => {
            const dnsMs = Date.now() - dns0;
            if (err) {
              netLog('warn', '回源 DNS 解析失败', { host, type: err.code, costMs: dnsMs }, true);
            } else if (redirsLeft === REDIRECT_LIMIT) {
              netLog('info', '回源网络环境', { host, edgeIp: address, family: 'IPv' + family, dnsMs });
            }
            cb(err, address, family);
          });
        },
      };
      if (isV6) reqOpts.family = 6;
      else if (forceFamily) reqOpts.family = forceFamily;
      const tConn = Date.now();
      let req;
      try {
        req = lib.request(reqOpts, onResponse);
      } catch (e) {
        // 同步抛错（协议不匹配、非法 header 等）必须转成 reject，不能让它冒泡成 uncaughtException
        return reject(e);
      }
      function onResponse(res) {
        const connectMs = Date.now() - tConn; // 建连+首字节到达的总等待（TTFB 近似）
        const status = res.statusCode;
        if (status >= 300 && status < 400 && res.headers.location && redirsLeft > 0) {
          res.resume();
          const next = new URL(res.headers.location, urlStr).toString();
          // 本机没有公网 IPv6 时，跳到 IPv6 边缘节点是 100% 失败的（现网占了 80% 的跳转），
          // 直接跳过并回到原始地址重新取节点（IPv4），省掉每片一次的必然失败 + 重试。
          let nextV6 = false;
          try { nextV6 = new URL(next).hostname.includes(':'); } catch (e) { nextV6 = false; }
          if (nextV6 && !hasGlobalIPv6() && v6Skips < 2) {
            v6Skips++;
            netLog('info', '回源跳过 IPv6 目标（本机无公网 IPv6）', { to: hostLabel(next), attempt: v6Skips });
            return doReq(targetUrl, redirsLeft - 1, 4);
          }
          netLog('info', '回源重定向', { from: hostLabel(u), to: hostLabel(next), status, connectMs });
          return doReq(next, redirsLeft - 1, forceFamily);
        }
        if (redirsLeft === REDIRECT_LIMIT) {
          netLog('info', '回源响应', { host: hostLabel(u), status, connectMs,
            contentType: res.headers['content-type'] || '', contentLength: res.headers['content-length'] || '' });
        }
        resolve({ res, status, headers: res.headers, url: urlStr, connectMs });
      }
      req.on('timeout', () => {
        netLog('warn', '回源请求超时', { host: hostLabel(u), timeoutMs: timeoutMs || 10000 }, true);
        req.destroy(new Error('upstream timeout'));
      });
      req.on('error', (e) => {
        // v5.2.1：双栈环境里 IPv6 路由常常是坏的（DNS 先返回 AAAA，连接被 RST/超时），
        // 这类「连不上」的源站用 IPv4 往往能通（国内访问 GitHub raw 等典型）。这里自动回退一次。
        const code = String(e.code || '');
        const canRetryV4 = !isV6 && !forceFamily &&
          /^(ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EADDRNOTAVAIL|EAI_AGAIN)$/.test(code);
        if (canRetryV4) {
          netLog('warn', '回源连接错误，改用 IPv4 重试', { host: hostLabel(u), type: code, error: e.message }, true);
          try { req.destroy(); } catch {}
          return doReq(urlStr, redirsLeft, 4);
        }
        netLog('warn', '回源连接错误', { host: hostLabel(u), type: code || classifyError(e), error: e.message }, true);
        reject(e);
      });
      req.end();
    };
    doReq(targetUrl, REDIRECT_LIMIT);
  });
}

// 纯透传：流式转发，不修改任何字节
function pipeUpstream(targetUrl, req, res, extraLog, onBytes) {
  const fwdHeaders = {};
  for (const k of Object.keys(req.headers)) {
    if (['host', 'connection', 'accept-encoding', 'content-length'].includes(k)) continue;
    fwdHeaders[k] = req.headers[k];
  }
  const startedAt = Date.now();
  let bytes = 0;
  fetchUpstream(targetUrl, { headers: fwdHeaders, timeoutMs: 15000 })
    .then(({ res: up, status, headers: upHeaders }) => {
      res.writeHead(status, upHeaders);
      up.on('data', (c) => { bytes += c.length; });
      up.pipe(res);
      // v5.2.10：直播流「上游正常结束」也要留痕——播放器侧表现为画面定住，
      // 日志里必须能区分「上游关了」和「我们掐断的」，否则下次排查又从零开始。
      up.on('end', () => {
        log('info', '透传流结束 ' + (extraLog || ''), { bytes: bytes, durationMs: Date.now() - startedAt, byClient: false });
      });
      up.on('error', (e) => {
        log('error', '透传流出错 ' + (extraLog || ''), { error: e.message });
        try { res.end(); } catch {}
      });
      res.on('close', () => { try { up.destroy(); } catch {} if (onBytes) onBytes(bytes); });
      log('info', '透传 ' + (extraLog || '') + ' ' + status + ' ' + (Date.now() - startedAt) + 'ms');
    })
    .catch((e) => {
      const cls = classifyError(e);
      log('error', '透传失败 ' + (extraLog || ''), { type: cls, error: e.message });
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'upstream_error', type: cls, message: e.message }));
      if (onBytes) onBytes(bytes);
    });
}

// 整页拉取（用于 m3u8 解析）；自动处理 gzip/deflate/br 压缩
function fetchText(url, headers, timeoutMs) {
  // v5.2.3：整页读取必须有「硬总时长 + 体积上限」。
  //   旧实现只靠 socket 空闲超时，遇到「隔几秒吐几个字节、永不结束」的网页/伪 m3u8 会永久挂住，
  //   频道质量检测会因此整批卡死（实测 716/1230 后 8 个 worker 全部僵死）。
  const idleMs = timeoutMs || 10000;
  const deadlineMs = Math.max(6000, idleMs * 2);
  const maxBytes = 8 * 1024 * 1024;
  return fetchUpstream(url, { headers, timeoutMs: idleMs }).then(({ res, status }) => {
    return new Promise((resolve, reject) => {
      let done = false;
      let bytes = 0;
      const chunks = [];
      const finish = (fn, v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        fn(v);
      };
      const timer = setTimeout(() => {
        try { res.destroy(new Error('fetch-text-deadline')); } catch {}
        finish(reject, new Error('读取响应超时（' + Math.round(deadlineMs / 1000) + 's）'));
      }, deadlineMs);
      let stream = res;
      const enc = (res.headers['content-encoding'] || '').toLowerCase();
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      stream.on('data', (c) => {
        bytes += c.length;
        if (bytes > maxBytes) {
          try { res.destroy(); } catch {}
          return finish(reject, new Error('响应体过大（超过 ' + Math.round(maxBytes / 1048576) + 'MB）'));
        }
        chunks.push(c);
      });
      stream.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (status < 200 || status >= 300) {
          return finish(reject, new Error('upstream status ' + status));
        }
        finish(resolve, buf);
      });
      stream.on('error', (e) => finish(reject, e));
      res.on('error', (e) => finish(reject, e));
      res.on('aborted', () => finish(reject, new Error('上游中断（aborted）')));
      res.on('close', () => { if (!done) finish(reject, new Error('上游连接已关闭')); });
    });
  });
}

// 把回源错误翻译成用户能据此行动的提示（源管理页直接展示）
function humanizeSourceError(e, srcUrl) {
  const m = String((e && e.message) || e || '');
  const code = String((e && e.code) || '');
  const host = (() => { try { return new URL(srcUrl).host; } catch { return ''; } })();
  const where = host ? `（${host}）` : '';
  if (/ECONNRESET|socket hang up/i.test(m) || /ECONNRESET/.test(code)) {
    return `源站连接被重置${where}：地址在当前网络已无法访问（raw.githubusercontent.com 等常被阻断）。` +
      '请改用「本地上传」或「文本粘贴」导入 M3U，或给 NAS 配置代理后重试';
  }
  if (/ETIMEDOUT|timeout/i.test(m)) return `源站响应超时${where}：网络不通或源站太慢，稍后重试或换地址`;
  if (/ENOTFOUND|EAI_AGAIN/i.test(m)) return `域名解析失败${where}：检查地址拼写 / NAS 的 DNS 与网络`;
  if (/ECONNREFUSED/i.test(m)) return `源站拒绝连接${where}：端口未开或被防火墙拦截`;
  if (/status 40[13]/.test(m)) return `源站拒绝访问${where}：可能需要登录/鉴权，或该地址已失效`;
  if (/status 404/.test(m)) return `地址不存在（404）${where}：订阅地址可能已变更或删除`;
  if (/not-hls|非 HLS/i.test(m)) return `源站返回的不是 M3U 播放列表${where}：请确认导入的是频道列表文件`;
  return m || '未知错误';
}

function classifyError(e) {
  const m = (e && e.message) ? e.message : String(e);
  if (/timeout/i.test(m)) return 'timeout';
  if (/status 404/.test(m)) return '404';
  if (/status 403/.test(m)) return '403';
  if (/status (5\d\d)/.test(m)) return '5xx';
  if (/parse|invalid/i.test(m)) return 'parse';
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|network|socket/i.test(m)) return 'connection';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// M3U 解析
// ---------------------------------------------------------------------------
function parseM3U(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const segs = [];
  let attrs = {};
  let pendingGroup = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      attrs = parseExtinf(line);
      pendingGroup = '';
    } else if (line.startsWith('#EXTGRP:')) {
      // 部分直播源用独立的 #EXTGRP:分组名 指定分组（不带 group-title 属性）
      pendingGroup = line.slice(8).trim();
    } else if (line.startsWith('#EXT-X-STREAM-INF')) {
      // 误把多码率主清单当直播源导入时：清空上一个频道的属性，避免台名串味
      attrs = {};
    } else if (!line.startsWith('#')) {
      if (pendingGroup && !attrs.group) attrs.group = pendingGroup;
      segs.push({ url: line, attrs });
      attrs = {};
      pendingGroup = '';
    }
  }
  return segs;
}

// 找出「引号外」的最后一个逗号：EXTINF 的标题从它之后开始。
// 旧实现用 lastIndexOf(',')，标题里带逗号（如 “CCTV1,高清”）或属性值里带逗号时会切错。
function lastCommaOutsideQuotes(s) {
  let quote = '';
  let idx = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = ''; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === ',') idx = i;
  }
  return idx;
}

function parseExtinf(line) {
  const out = {};
  // 兼容三种属性写法：key="v"、key='v'、key=v（无引号，到空白/逗号为止）
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|'([^']*)'|([^\s,]+))/g;
  let m;
  while ((m = re.exec(line))) out[camel(m[1])] = (m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4])) || '';
  const comma = lastCommaOutsideQuotes(line);
  if (comma >= 0) out.title = line.slice(comma + 1).trim();
  return out;
}
function camel(k) {
  const map = {
    'tvg-id': 'tvgId', 'tvg-name': 'tvgName', 'tvg-logo': 'logo',
    'group-title': 'group', 'group-title-letter': 'groupLetter',
  };
  return map[k] || k;
}

function buildM3U(chList) {
  const lines = ['#EXTM3U'];
  for (const c of chList) {
    const name = c.name || c.tvgName || 'Unknown';
    const attr = [];
    if (c.tvgId) attr.push(`tvg-id="${c.tvgId}"`);
    if (c.tvgName || c.name) attr.push(`tvg-name="${c.tvgName || c.name}"`);
    if (c.logo) attr.push(`tvg-logo="${c.logo}"`);
    if (c.group) attr.push(`group-title="${c.group}"`);
    lines.push(`#EXTINF:-1 ${attr.join(' ')},${name}`);
    lines.push(c.url);
  }
  return lines.join('\n') + '\n';
}

// 上游内容是否真的是 HLS 播放列表。
// v5.2.1：很多源站在“频道下线/需要登录/防盗链”时返回的是纯文本或 HTML 错误页，
// 旧实现把它当成 m3u8 继续改写成一条 /proxy/ts?url=<错误文案>，播放器拿到的是**垃圾清单**
// （既没有 #EXTM3U 也没有 #EXTINF），表现为「点开就报错/一直转圈」。
function isHlsPlaylistText(text) {
  const t = String(text || '');
  if (!t.trim()) return false;
  if (!/^\s*#EXTM3U/im.test(t) && !/#EXTINF/i.test(t)) return false;
  // 真正的 HLS 清单必带 RFC 8216 的必备标签：媒体清单 #EXT-X-TARGETDURATION，
  // 多码率主清单 #EXT-X-STREAM-INF。像 iFansClub 把「频道列表」当播放列表返回的情况
  // （只有 #EXTM3U + #EXTINF + x-tvg-url），必须判为非 HLS，否则播放器解析出的是频道表。
  return /#EXT-X-(TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE|PLAYLIST-TYPE|ENDLIST)/i.test(t);
}

// 从多码率主清单（#EXT-X-STREAM-INF）里取第一个子清单地址
function firstVariantUri(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith('#EXT-X-STREAM-INF')) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j].trim();
      if (!l) continue;
      if (l.startsWith('#')) { if (l.startsWith('#EXT-X-STREAM-INF')) break; continue; }
      return absUrl(l, baseUrl);
    }
  }
  return '';
}

// 解析分片 m3u8（含序号、是否直播）
function parseMediaPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const segs = [];
  let targetDuration = 10;
  let mediaSeq = 0;
  let ended = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseInt(line.split(':')[1], 10) || 10;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSeq = parseInt(line.split(':')[1], 10) || 0;
    } else if (line === '#EXT-X-ENDLIST') {
      ended = true;
    } else if (line && !line.startsWith('#')) {
      segs.push(absUrl(line, baseUrl));
    }
  }
  return { segs, targetDuration, mediaSeq, ended, raw: text };
}

function absUrl(u, base) {
  try {
    let b = base;
    // 国内部分直播源（如按「纯数字频道 ID」提供聚合地址的 iFansClub/咪咕中继）把相对地址
    // 当成「频道目录」下的文件：/629942219/01.m3u8。而 RFC 会解析成根路径 /01.m3u8，
    // 实测上游直接返回「地址格式错误」→ 该频道必然看不了。
    // 规则：基地址末段是纯数字频道 ID，且相对地址不含 '/' 时，按目录方式解析。
    if (b && u && !/^[a-z][a-z0-9+.-]*:/i.test(u) && u.indexOf('/') < 0) {
      try {
        const bu = new URL(b);
        const last = bu.pathname.split('/').filter(Boolean).pop() || '';
        if (/^\d{4,}$/.test(last)) {
          if (!bu.pathname.endsWith('/')) bu.pathname += '/';
          b = bu.toString();
        }
      } catch (_) {}
    }
    return new URL(u, b).toString();
  } catch { return u; }
}

// 统一改写：把 m3u8 内的分片 / 子列表 / 加密 KEY / MAP 初始化段全部改写为走 XTE 代理。
// - 分片走 /proxy/ts?sid=...（命中会话缓冲/预取）
// - 子多码率 m3u8 走 /proxy/m3u8?url=...（继续由 servePlaylist 处理，sid 透传以便同会话）
// - EXT-X-KEY / EXT-X-MAP 的 URI 走 /proxy/ts（密钥/初始化段也需代理，否则外网取不到）
// baseUrl 用于把源站相对地址解析成绝对地址。
function rewriteMediaPlaylist(raw, proxyBase, sid, badKeys, baseUrl, line) {
  const lines = raw.split(/\r?\n/);
  const out = [];
  let pendingDisc = false;
  const sidParam = '&sid=' + encodeURIComponent(sid);
  // 把线路标识透传到分片/子清单 URL，保证播放器后续 /proxy/ts 请求仍能识别真实线路
  // （否则 /proxy/ts 不带线路信息，detectLine 会退回按 Host/IP 猜测，FRP/IPv6 被误判成内网）
  const lineParam = line ? '&line=' + encodeURIComponent(line.toLowerCase()) : '';
  // v5.2.1 关键修复：代理地址必须带「能被播放器识别的扩展名」。
  // 旧写法 /proxy/ts?url=... 的 path 末尾没有 .ts，ffmpeg 系播放器（Kodi/mpv/TiviMate/多数
  // 电视盒子内置解码器）会在 hls.c 的 allowed_segment_extensions 检查里直接拒播：
  //   "URL ... is not in allowed_segment_extensions" → 表现为「导入源后电视直播看不了」。
  // 因此统一改成 /proxy/ts/<sid>.ts?url=... 与 /proxy/m3u8/<sid>.m3u8?url=...，
  // 路径带扩展名，真实地址仍放在 query 里（路由侧同时兼容旧格式）。
  const rewriteUri = (u, forcedExt) => {
    const abs = baseUrl ? absUrl(u, baseUrl) : u;
    const isNested = /\.m3u8?(\?|$)/i.test(abs);
    const suffix = (isNested ? '' : sidParam) + lineParam;
    // v5.2.6：分片/子清单地址同样要带访问令牌，否则播放器取片会被 401 拦下
    if (isNested) {
      return withPlayKey(proxyBase + '/proxy/m3u8/' + encodeURIComponent(sid) + '.m3u8?url=' +
        encodeURIComponent(abs) + suffix);
    }
    const ext = forcedExt || '.ts';
    return withPlayKey(proxyBase + '/proxy/ts/' + encodeURIComponent(sid) + ext + '?url=' +
      encodeURIComponent(abs) + suffix);
  };
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { out.push(line); continue; }
    if (trimmed.startsWith('#')) {
      if (trimmed.startsWith('#EXT-X-KEY:')) {
        // 密钥 URI：用 .key 结尾，避免部分播放器按扩展名过滤（内容仍是原始密钥字节）
        line = line.replace(/URI="([^"]+)"/i, (m, u) => 'URI="' + rewriteUri(u, '.key') + '"');
      } else if (trimmed.startsWith('#EXT-X-MAP:')) {
        // 初始化段：fMP4 用 .mp4，TS 用 .ts（都在播放器允许的扩展名列表内）
        const mapExt = /\.ts(\?|$)/i.test(trimmed) ? '.ts' : '.mp4';
        line = line.replace(/URI="([^"]+)"/i, (m, u) => 'URI="' + rewriteUri(u, mapExt) + '"');
      } else if (/^#EXT-X-(MEDIA|I-FRAME-STREAM-INF|SESSION-KEY|PRELOAD-HINT):/i.test(trimmed) && /URI="/i.test(trimmed)) {
        // v5.2.1：多码率主清单里的音轨/字幕轨（#EXT-X-MEDIA URI）以前没改写，
        // 结果是播放器去 XTE 上找 /ysp-vip/xxx/audio.m3u8 → 404，表现为「有画面没声音」
        // 或直接黑屏。这类 URI 本身也是 m3u8（或分片），统一交给 rewriteUri 判断。
        line = line.replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + rewriteUri(u) + '"');
      }
      out.push(line);
      continue;
    }
    // 数据行：分片或子 m3u8
    const abs = baseUrl ? absUrl(trimmed, baseUrl) : trimmed;
    const key = segKey(abs);
    if (badKeys && badKeys.has(key)) {
      if (!pendingDisc) { out.push('#EXT-X-DISCONTINUITY'); pendingDisc = true; }
      continue;
    }
    pendingDisc = false;
    // 分片地址统一带扩展名（见 rewriteUri 注释）：.m3u8 走子清单，其余按分片走 .ts
    out.push(rewriteUri(abs));
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// 会话与缓冲子系统（v4.1 统一智能缓冲模式）
// ---------------------------------------------------------------------------
class SegmentSession {
  constructor(channelUrl, chan) {
    this.channelUrl = channelUrl;
    this.chan = chan || {};
    this.id = crypto.createHash('sha1').update(channelUrl).digest('hex').slice(0, 12);
    this.segs = new Map();       // segKey -> { buffer, contentType, at, url }
    this.order = [];             // 滑动窗口 segKey 顺序
    this.cacheBytes = 0;         // 当前缓存占用字节（用于 4K 大分片的字节上限淘汰）
    this.streaming = new Map();  // segKey -> InFlight（统一在途下载：按需流+预取共享）
    this.lastSegs = [];          // 最新索引分片绝对URL列表（顺序）
    this.playlistRaw = '';
    this.mediaSeq = 0;
    this.targetDuration = 10;
    this.createdAt = Date.now();
    this.activeAt = Date.now();
    this.active = 0;             // 活跃连接计数
    this.mode = 'smart';         // v4.1 统一智能缓冲模式
    this.consecutiveFail = 0;
    this.badKeys = new Set();
    this.stats = { hit: 0, miss: 0, prefetched: 0, fail: 0, prefetchFail: 0 };
    this.refreshing = null;
    this.lastRefreshAt = 0;       // 上次成功回源 m3u8 的时间戳（节流用）
    this.refreshFails = 0;        // 连续刷新失败次数（退避用）
    this.destroyed = false;
    this.lastClientAt = Date.now(); // 最近一次「观众请求」(m3u8/分片) 时间，用于门控后台活动与判定播放状态
    this.lastSegServedAt = 0;       // 最近一次成功向观众发送分片的时间
    this.lastErrAt = 0;             // 最近一次回源/传输错误时间
    this.lastErrMsg = '';
    this.stalledSince = 0;          // 首次进入 stalled（有连接但长时间无分片送达）的时间戳，用于自动恢复
    // 统一的在途中下载登记表（segKey -> InFlight）。
    // 按需流式回源与后台预取共用同一条上游连接，彻底消除「同一 10MB 分片被下载两次」的带宽争抢。
    this.streaming = new Map();
    this._prefQueue = [];         // 串行化预取队列（URL 列表）
    this._prefRunning = false;    // 预取队列是否正在消费
    this._prefInFlight = null;    // 当前正在下载的预取 URL（去重用）
    this._avgSegBytes = 0;        // 最近分片平均字节数（EWMA），用于判断大小片、自适应预取深度
    // 客户端连接元数据（连接明细）
    this.clientIp = '';
    this.terminal = '';
    this.line = '';
    this.lastSeen = 0;
    this.userAgent = '';
  }

  // 记录客户端信息（每次播放请求更新，取最近一次）
  noteClient(req, lineHint) {
    const ip = clientIp(req);
    if (ip) this.clientIp = ip;
    this.terminal = detectTerminal(req);
    const ua = (req && req.headers && req.headers['user-agent'] || '').toString();
    if (ua) this.userAgent = ua;
    // 线路以播放列表请求（/m3u/frp 等）为权威；分片请求没有 ?line=，
    // 不要用 Host 头回退去覆盖已建立的 FRP/IPv6 线路，否则会显示成内网。
    if (lineHint) {
      this.line = lineHint;
    } else if (req) {
      try {
        const u = new URL(req.url, 'http://x');
        const ql = u.searchParams.get('line');
        if (ql && /^(inner|ipv6|frp)$/i.test(ql)) this.line = ql.toUpperCase();
      } catch (_) {}
    }
    this.lastSeen = Date.now();
  }

  // 标记一次「观众活动」：播放器实际发起了 m3u8 或分片请求。
  // 与 activeAt（任何请求结束都会刷新）不同，lastClientAt 仅在有真实观众请求时刷新，
  // 用于判断切台后该频道是否还有人看、是否还需要后台预取/保活。
  markViewerActivity() {
    this.lastClientAt = Date.now();
    this.activeAt = Date.now();
  }

  // 最近 activeWindowMs 内是否还有观众请求（true=正在被观看/刚切走）
  hasRecentViewer(winMs) {
    return (Date.now() - this.lastClientAt) < (winMs || config.activeWindowMs || 45000);
  }

  // 播放状态判定（供日志/连接明细展示）：
  //  - playing：有活跃连接 或 最近 20s 内成功发过分片
  //  - stalled：有观众但最近一个分片窗口内没取新片（疑似转圈/缓冲）
  //  - idle：观众已切走，只剩后台进程在跑
  //  - error：最近发生过回源错误
  playState() {
    const now = Date.now();
    if (this.lastErrAt && now - this.lastErrAt < 15000) return 'error';
    if (this.active > 0) {
      // 有观众在请求，但超过 1.5 个分片时长没成功发出过分片 → 疑似卡顿（缓冲跟不上）
      if (this.lastSegServedAt && now - this.lastSegServedAt > this.targetDuration * 1500) return 'stalled';
      return 'playing';
    }
    if (this.lastSegServedAt && now - this.lastSegServedAt <= (this.targetDuration * 1000 * 2)) return 'playing';
    if (this.hasRecentViewer()) {
      return this.lastSegServedAt && now - this.lastSegServedAt > (this.targetDuration * 1000 * 2.5) ? 'stalled' : 'playing';
    }
    return 'idle';
  }

  reqStart() { this.active++; this.touch(); }
  reqEnd() { this.active = Math.max(0, this.active - 1); this.touch(); }
  touch() { this.activeAt = Date.now(); }

  isIdle(ttlMs) {
    if (this.active > 0) return false;
    return Date.now() - this.activeAt > ttlMs;
  }

  // 回源刷新最新索引。
  // 关键设计（v4.1.1）：
  //  - 节流：距上次成功刷新不足 refreshMinIntervalMs 且已有索引时，直接复用，不回源（避免播放器高频轮询打爆源站）。
  //  - 序号守护：源站多 CDN 节点可能返回滞后的旧清单（mediaSeq 回退），会导致播放器反复请求已淘汰旧片而卡顿，
  //    这里拒绝比当前更旧的清单。
  //  - 失败退避：连续失败时拉长回源间隔，避免在源站限流时持续重试压垮连接。
  async refresh() {
    if (this.refreshing) return this.refreshing;
    const now = Date.now();
    const hasIndex = !!this.playlistRaw;
    const since = now - this.lastRefreshAt;
    const minGap = config.refreshMinIntervalMs || 0;
    // 失败退避：连续失败 N 次时，最小间隔翻倍（上限 15s），给源站恢复时间
    const backoff = this.refreshFails > 0
      ? Math.min(15000, minGap * Math.pow(2, Math.min(this.refreshFails - 1, 3)))
      : 0;
    if (hasIndex && since < Math.max(minGap, backoff)) {
      // 节流命中：返回当前内存索引，不回源
      return { segs: this.lastSegs, mediaSeq: this.mediaSeq, targetDuration: this.targetDuration, cached: true, throttled: true };
    }
    this.refreshing = (async () => {
      const t0 = Date.now();
      try {
        const buf = await fetchText(this.channelUrl, {
          'User-Agent': 'Mozilla/5.0 (XTE-IPTV/4.1; +native-hls)',
        });
        const text = buf.toString('utf8');
        // v5.2.1：上游不是 HLS（错误页/纯文本/JSON）时直接判失败，保住上一份可用索引，
        // 绝不把垃圾内容写进 playlistRaw。
        if (!isHlsPlaylistText(text)) {
          throw new Error('upstream-not-hls: ' + text.replace(/\s+/g, ' ').trim().slice(0, 120));
        }
        const pl = parseMediaPlaylist(text, this.channelUrl);
        // 序号守护：只接受不落后于当前的清单
        if (this.playlistRaw && pl.mediaSeq > 0 && this.mediaSeq > 0 && pl.mediaSeq < this.mediaSeq) {
          log('warn', '索引序号回退，已丢弃旧清单 session=' + this.id,
            { gotSeq: pl.mediaSeq, curSeq: this.mediaSeq, ageMs: since, costMs: Date.now() - t0 });
          this.refreshFails = 0;
          this.lastRefreshAt = Date.now();
          return { segs: this.lastSegs, mediaSeq: this.mediaSeq, targetDuration: this.targetDuration, cached: true, stale: true };
        }
        const seqChanged = pl.mediaSeq !== this.mediaSeq;
        this.playlistRaw = text;
        this.lastSegs = pl.segs;
        this.mediaSeq = pl.mediaSeq;
        this.targetDuration = pl.targetDuration;
        this.lastRefreshAt = Date.now();
        this.refreshFails = 0;
        log('info', '索引同步 session=' + this.id,
          { segs: pl.segs.length, seq: pl.mediaSeq, seqChanged, costMs: Date.now() - t0, bytes: buf.length });
        return pl;
      } catch (e) {
        this.refreshFails++;
        log('error', '索引刷新失败 session=' + this.id,
          { type: classifyError(e), error: e.message, fails: this.refreshFails, costMs: Date.now() - t0 });
        throw e;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  get(key) {
    const item = this.segs.get(key);
    if (!item) return null;
    if (Date.now() - item.at > config.segmentTtlMs) {
      this.evict(key);
      log('info', '分片过期剔除 session=' + this.id, { key: shortKey(key) });
      return null;
    }
    return item;
  }

  put(key, url, buffer, contentType) {
    // v5.2.2：大分片不进缓存。4K 单分片 40~60MB，缓存里最多躺 1 片（实测 hit 恒为 0），
    // 却要额外占住 1~2 倍内存（chunks + Buffer.concat 结果），并使整个会话缓存被挤成 1 片。
    // 直接直传播放器，缓存放给真正能命中的高清小分片。
    const cacheMaxSeg = (config.segCacheMaxMB > 0 ? config.segCacheMaxMB : 24) * 1024 * 1024;
    if (!buffer || buffer.length > cacheMaxSeg) {
      if (this.segs.has(key)) this.evict(key);
      return;
    }
    if (this.segs.has(key)) this.evict(key);
    this.segs.set(key, { buffer, contentType, at: Date.now(), url });
    this.cacheBytes += buffer.length;
    CACHE_STATE.bytes += buffer.length;
    if (!this.order.includes(key)) this.order.push(key);
    const maxBytes = config.maxCacheBytes || (96 * 1024 * 1024);
    while ((this.order.length > config.cacheWindow || this.cacheBytes > maxBytes) && this.order.length > 1) {
      const oldKey = this.order.shift();
      if (oldKey !== key) this.evict(oldKey);
    }
    trimGlobalCache();
  }

  evict(key) {
    const it = this.segs.get(key);
    if (it) {
      const len = it.buffer ? it.buffer.length : 0;
      this.cacheBytes -= len;
      CACHE_STATE.bytes = Math.max(0, CACHE_STATE.bytes - len);
    }
    this.segs.delete(key);
    const i = this.order.indexOf(key);
    if (i >= 0) this.order.splice(i, 1);
  }

  // 把预取 URL 投入队列。后台预取允许与播放器「当前流式下载」并发（最多 1 路预取），
  // 这样下一片能在播放器消费当前片时提前备好，避免每片都等回源（实测高清片回源 4~5s，
  // 串行预取会永远落在播放后面、每片 miss 转圈圈）。
  // 去重以 streaming（在途下载）为准：若该分片正在被播放器流式回源，预取直接复用、不重复下载。
  _enqueuePrefetch(url) {
    if (!this._prefetchAllowed()) return;
    const key = segKey(url);
    if (this.segs.has(key) || this.streaming.has(key) || this.badKeys.has(key)) return;
    if (this._prefQueue.includes(url) || this._prefInFlight === url) return;
    this._prefQueue.push(url);
    // 队列保持精简：按自适应深度（大分片1片、小分片prefetchAhead片）保留最新待取，丢弃过旧的
    const depth = this._prefetchDepth();
    while (this._prefQueue.length > depth + 1) this._prefQueue.shift();
    this._drainPrefetchQueue();
  }

  // 单路后台预取：_prefRunning 作为「是否有预取在跑」的闸门，保证同一时刻最多 1 路预取回源，
  // 不会与播放器流形成多路 10MB 突发；而在途去重(streaming Map)保证同一片绝不重复下载。
  // v5.0.1 回退对齐 v4.1.2：只要本会话有最近观众就积极预取，不再按「全局同时观看会话数」门控。
  //   v4.1.3+ 曾加 prefetchMaxViewers(>1 路并发就关预取)，但日志(log28)显示在某些场景该计数
  //   会把唯一真实会话也误判为多路，导致 prefetched 永远为 0、每片冷启动转圈。v4.1.2 无此门控、
  //   单/多路都流畅，故移除。大分片自适应深度(4K 只预取1片)保留，避免 54MB 分片额外占带宽。
  _prefetchAllowed() {
    if (this.destroyed || !this.hasRecentViewer()) return false;
    // v5.2.2：大于缓存阈值的分片（4K 40~60MB 级）put() 会直接丢弃不缓存，
    // 预取它们既没有任何命中收益，又要多占一份内存与带宽，直接关掉预取。
    const cacheMaxSeg = (config.segCacheMaxMB > 0 ? config.segCacheMaxMB : 24) * 1024 * 1024;
    if ((this._avgSegBytes || 0) > cacheMaxSeg) return false;
    return true;
  }
  _prefetchDepth() {
    // 以最近分片平均体积判断大小片：>20MB 视为 4K 大分片，只预取 1 片；否则用配置深度。
    const big = (this._avgSegBytes || 0) > 20 * 1024 * 1024;
    return big ? 1 : (config.prefetchAhead || 3);
  }
  async _drainPrefetchQueue() {
    if (this._prefRunning || !this._prefetchAllowed()) return;
    this._prefRunning = true;
    try {
      while (this._prefQueue.length) {
        const url = this._prefQueue.shift();
        const key = segKey(url);
        if (this.segs.has(key) || this.streaming.has(key) || this.badKeys.has(key)) continue;
        // 每取一片都重新评估：观众可能已切走
        if (!this._prefetchAllowed()) { this._prefQueue = []; break; }
        // 全局保护：内存过高（多为 4K 大分片堆积）时暂停预取，避免 OOM。
        // 闸门用可配置的 prefetchMemLimitMB（默认1100MB）。
        // v5.0.1：移除「播放器流占满并发槽位就退让」的判断——fetchSegment 已不再经过
        // DOWNLOAD_SCHED，activeCount 不再反映回源负载；该判断在单路场景会误饿预取。
        const memMB = process.memoryUsage().rss / 1024 / 1024;
        const memLimit = (config.prefetchMemLimitMB > 0 ? config.prefetchMemLimitMB : 1100);
        if (memMB > memLimit) {
          this._prefQueue.unshift(url); // 放回队首，稍后重试
          break;
        }
        this._prefInFlight = url;
        try {
          await this.fetchSegment(url, true);
        } catch {
          // 预取失败已在 fetchSegment 内统计；继续取下一个，不阻塞队列
        } finally {
          this._prefInFlight = null;
        }
      }
    } finally {
      this._prefRunning = false;
      this._prefInFlight = null;
    }
  }

  // 预热：从索引第 startFrom 片开始预取前 N 片（用于首载/刷新后补 buffer）
  warmPrefetch(startFrom) {
    if (!this._prefetchAllowed()) return; // 多路并发时不预取，把带宽让给实时流
    const list = this.lastSegs;
    if (!list.length) return;
    const n = this._prefetchDepth();
    for (let k = 0; k < n; k++) {
      const u = list[startFrom + k];
      if (!u) break;
      this._enqueuePrefetch(u);
    }
  }

  // 按需预拉取：定位当前分片在最新索引中的位置，续拉后 N 片（串行）
  prefetchAhead(currentUrl) {
    if (isProgressiveMedia(currentUrl)) return; // v5.2.10：直播流不预取（会开第二条永不断开的回源）
    if (!this._prefetchAllowed()) return; // 切台/多路并发时停止预取，把带宽让给当前频道
    const curKey = segKey(currentUrl);
    const list = this.lastSegs;
    if (!list.length) return;
    let idx = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      if (segKey(list[i]) === curKey) { idx = i; break; }
    }
    if (idx < 0) {
      // 当前片不在最新索引（可能是旧序号）：从索引开头预热
      this.warmPrefetch(0);
      return;
    }
    const n = this._prefetchDepth();
    for (let k = 1; k <= n; k++) {
      const u = list[idx + k];
      if (!u) break;
      this._enqueuePrefetch(u);
    }
  }

  // 统一的「在途下载」入口：按需流(streamSegmentToClient)与后台预取都走这里，
  // 用 streaming Map 按 key 去重，保证同一个分片全局只有一条回源连接，
  // 彻底修复 v4.1.1 首载时「流式回源」与「预取」各下一遍 10MB 分片、双倍争抢带宽导致 CCTV5 卡顿的问题。
  // prefetch=true 仅作为后台等待者（不向播放器推流），下载完成即缓存命中。
  fetchSegment(url, prefetch) {
    const key = segKey(url);
    const existing = this.streaming.get(key);
    // v5.0.1 关键修复（回退对齐 v4.1.2）：播放器请求命中一条在途下载（无论是预取还是实时流）
    // 时，一律复用同一条回源连接，由 streamSegmentToClient 的 catch-up 补发已缓冲数据。
    // 绝不能 abort 重启——v5.0 曾在这里对「纯预取在途」做优先级提权（destroy 上游再以高优先级
    // 重建），结果每个预取分片在播放器请求时被销毁、已下载的几 MB 全部丢弃，prefetched 永远
    // 为 0、每片都冷启动等 5~8s 回源，导致所有终端转圈卡顿（log28 铁证）。v4.1.2 无调度器、
    // 所有回源直接 fetchUpstream 同优先级，靠在途复用 + catch-up 即流畅（log27）。
    if (existing) return existing.promise;
    const t0 = Date.now();
    const inflight = {
      streamers: 0, chunks: [], bytes: 0, aborted: false, finished: false,
      clients: [], contentType: 'video/mp2t', startedAt: t0, slowClient: false,
      resolve: null, reject: null, promise: null, upstream: null,
      lastDataAt: t0, aborter: null,
      // v5.2.10：直播流（FLV/MP4 直连）没有「结束」，sweepInflight 不按年龄强杀。
      // 排除 .ts：HLS 分片有明确结束，必须保留 age 强杀（防「永不结束的假分片」撑爆内存）。
      live: isProgressiveMedia(url) && !/\.ts(\?|$)/i.test(url),
    };
    inflight.promise = new Promise((resolve, reject) => {
      inflight.resolve = resolve;
      inflight.reject = reject;
    });
    this.streaming.set(key, inflight);

    // 对齐 v4.1.2：所有回源（播放器实时流 + 后台预取）直接 fetchUpstream，不经全局优先级
    // 调度器排队/抢占。调度器在单路/少量终端场景会让预取在 6 槽位逻辑中被反复抢占/中止，
    // 反而把预取饿死（prefetched=0）。同一会话内串行预取 + 在途去重已足够控制带宽突发。
    // 超时同样对齐 v4.1.2：targetDuration*1000（约 10s），有数据持续到达会自动重置。
    fetchUpstream(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (XTE-IPTV/4.1; +native-hls)' },
      timeoutMs: (this.targetDuration * 1000) || 12000,
    }).then(({ res: up, status, headers: h }) => {
      if (status < 200 || status >= 300) {
        up.resume();
        throw new Error('upstream status ' + status);
      }
      inflight.contentType = h['content-type'] || 'video/mp2t';
      inflight.upstream = up;
      inflight.startedAt = Date.now();
      inflight.lastDataAt = Date.now();
      let backpressureSince = 0;

      // v5.2.2：在途分片统一中止入口（超大 / 停滞 / 会话销毁都走这里）。
      // 关键点：立刻把 chunks 数组清空——旧版只 destroy 上游，已缓冲的几十 MB
      // 要等 GC 才回收；4K 场景下一条永不结束的「分片」就能把 RSS 顶到数 GB。
      inflight.aborter = (reason) => {
        if (inflight.aborted || inflight.finished) return;
        inflight.aborted = true;
        inflight.chunks.length = 0;
        try { up.destroy(); } catch {}
        for (const c of inflight.clients) { try { if (c.headerSent) c.res.destroy(); } catch {} }
        inflight.clients = [];
        this.streaming.delete(key);
        const e = new Error(reason);
        e.code = 'XTE_INFLIGHT_ABORT';
        try { inflight.reject(e); } catch {}
      };

      // 注意：v4.1.3 曾在这里对「持续背压 8s」的客户端强杀上游，实测会误杀正常按 HLS 节奏消费的播放器
      // （尤其 4K 大分片，播放器边下边解，write() 返回 false 是常态而非异常），导致分片被截断、
      // 播放器报「无法播放」。v4.1.4 改为：背压时仅暂停上游（内存与带宽都被约束在一个缓冲内），
      // 客户端断开由 streamSegmentToClient 的 res 'close' 中止上游，不再按时间强杀。

      const onDrain = () => {
        if (inflight.aborted) return;
        const backpressured = inflight.clients.some((c) => c.paused);
        if (!backpressured) {
          if (backpressureSince) {
            const waited = Date.now() - backpressureSince;
            if (waited >= 1000 && !inflight.slowClient) {
              inflight.slowClient = true;
              log('warn', '客户端接收缓慢（疑似弱网/解码跟不上），已背压暂停回源 session=' + this.id,
                { key: shortKey(key), waitedMs: waited, bytesBuffered: inflight.bytes,
                  channel: (this.chan && this.chan.name) || '', terminal: this.terminal,
                  globalKbps: DOWNLOAD_SCHED.kbps() });
            }
            backpressureSince = 0;
            try { up.resume(); } catch {}
          }
        }
      };

      up.on('data', (chunk) => {
        if (inflight.aborted) return;
        inflight.lastDataAt = Date.now();
        inflight.bytes += chunk.length;
        // v5.2.2：单个分片的在途缓冲硬上限。分片 URL 若实际是「永不结束的直播流」
        // 或源站不按 Content-Length 收尾，chunks 会以回源速度无限增长（实测一条 4MB/s
        // 的假分片 60s 就把 RSS 顶到 325MB，持续一夜即 GB 级）。超限立刻中止，播放器重试下一片。
        const capBytes = (config.maxInflightMB > 0 ? config.maxInflightMB : 64) * 1024 * 1024;
        if (inflight.bytes > capBytes) {
          log('warn', '分片超出在途上限，已中止回源 session=' + this.id,
            { key: shortKey(key), bytes: inflight.bytes, limitMB: Math.round(capBytes / 1024 / 1024),
              channel: (this.chan && this.chan.name) || '', contentType: inflight.contentType });
          inflight.aborter('segment-too-large');
          return;
        }
        inflight.chunks.push(chunk);
        for (const c of inflight.clients) {
          try {
            if (!c.headerSent) {
              c.res.writeHead(200, {
                'Content-Type': inflight.contentType,
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-cache',
              });
              c.headerSent = true;
              c.firstByteMs = Date.now() - t0;
              log('info', '分片首包到达 session=' + this.id,
                { key: shortKey(key), ttfbMs: c.firstByteMs, shared: inflight.streamers > 1,
                  globalKbps: DOWNLOAD_SCHED.kbps() });
            }
            if (!c.res.write(chunk)) {
              c.paused = true;
              if (!backpressureSince) backpressureSince = Date.now();
              c.res.once('drain', () => { c.paused = false; onDrain(); });
            }
          } catch (e) {
            c.done = true;
          }
        }
        const anyPaused = inflight.clients.some((c) => c.paused);
        if (anyPaused) {
          // 背压即暂停上游：客户端能消费多少就回源多少，内存与出口带宽都被约束在一个缓冲内，
          // 不再把整段 60MB 大分片堆进内存。客户端断开会由 removeClient 中止上游。
          up.pause();
        }
      });

      up.on('end', () => {
        if (inflight.aborted) return;
        inflight.finished = true;
        const buffer = Buffer.concat(inflight.chunks);
        // v5.2.2：拼接完成后立刻释放分块引用，避免「chunks + concat 结果」长期双份占内存
        inflight.chunks.length = 0;
        // EWMA 记录最近分片体积，用于自适应预取深度（>20MB 视为 4K 大分片，只预取1片）
        this._avgSegBytes = this._avgSegBytes ? this._avgSegBytes * 0.7 + inflight.bytes * 0.3 : inflight.bytes;
        this.put(key, url, buffer, inflight.contentType);
        const cost = Date.now() - t0;
        DOWNLOAD_SCHED.recordBytes(inflight.bytes, cost);
        for (const c of inflight.clients) {
          try { if (!c.headerSent) c.res.writeHead(200, { 'Content-Type': inflight.contentType, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' }); c.res.end(); } catch {}
        }
        this.streaming.delete(key);
        if (prefetch) {
          this.stats.prefetched++;
          log('info', '预拉取成功 session=' + this.id,
            { key: shortKey(key), size: inflight.bytes, costMs: cost,
              rate: cost ? Math.round(inflight.bytes * 1000 / cost / 1024) + 'KB/s' : '-',
              globalKbps: DOWNLOAD_SCHED.kbps() });
        } else {
          this.consecutiveFail = 0;
          log('info', '分片流式回源完成 session=' + this.id,
            { channel: (this.chan && this.chan.name) || '', key: shortKey(key),
              size: inflight.bytes, costMs: cost,
              rate: cost ? Math.round(inflight.bytes * 1000 / cost / 1024) + 'KB/s' : '-',
              shared: inflight.streamers, slowClient: inflight.slowClient,
              buffered: this.segs.size, hit: this.stats.hit, miss: this.stats.miss,
              activeDl: DOWNLOAD_SCHED.activeCount(), queuedDl: DOWNLOAD_SCHED.queued(),
              globalKbps: DOWNLOAD_SCHED.kbps(),
              memMB: Math.round(process.memoryUsage().rss / 1024 / 1024) });
        }
        inflight.resolve(buffer);
      });

      up.on('error', (e) => {
        if (inflight.finished) return;
        inflight.aborted = true;
        this.streaming.delete(key);
        inflight.reject(e);
      });
    }).catch((e) => {
      const cost = Date.now() - t0;
      // 关键：只销毁「已经开始流式发送（响应头已发）」的客户端连接。
      // 对于尚未发头的客户端（如 serveSegment 还在等首包、准备走重试/204兜底），
      // 不能销毁它的 res，否则调用方后续 writeHead(204) 会抛 ECONNRESET/socket hang up。
      const pending = [];
      for (const c of inflight.clients) {
        if (c.headerSent) { try { c.res.destroy(); } catch {} }
        else pending.push(c);
      }
      inflight.clients = pending;
      this.streaming.delete(key);
      const preempted = prefetch && /preempt/i.test(e.message || '');
      if (prefetch) {
        if (!preempted) {
          this.stats.prefetchFail++;
          log('warn', '预拉取失败 session=' + this.id,
            { key: shortKey(key), type: classifyError(e), error: e.message, costMs: cost });
        }
        // 预取被抢占属正常调度（为播放器实时流让路），不计失败、不打日志；
        // 它不向任何播放器推流，直接 reject 即可。
      } else {
        this.stats.fail++;
        this.consecutiveFail++;
        this.lastErrAt = Date.now();
        this.lastErrMsg = e.message;
        log('error', '分片回源失败 session=' + this.id,
          { key: shortKey(key), type: classifyError(e), error: e.message, costMs: cost, fails: this.consecutiveFail });
      }
      inflight.reject(e);
    });

    return inflight.promise;
  }

  // 按需流式回源单个分片给播放器：加入在途下载的广播列表（多客户端共享同一条回源流），
  // 收到上游数据立即写出（低 TTFB），边收边缓存。播放器提前断开则移除该消费者，
  // 仅当没有其它播放器消费者时才中止上游（预取等待者不持有连接，不影响中止决策）。
  //
  // 关键：若该分片已在下载中（常见于首载 warmPrefetch 已先发起、播放器随后请求同片），
  // 新客户端必须先补发「挂载前已缓冲的全部数据」，再续接后续数据，否则会得到截断分片而播放失败。
  streamSegmentToClient(targetUrl, res) {
    const key = segKey(targetUrl);
    // 启动或复用在途下载：fetchSegment 内部按 key 去重，返回同一个 Promise。
    const promise = this.fetchSegment(targetUrl, false);
    const inflight = this.streaming.get(key);
    if (!inflight) {
      // 理论上不会发生（fetchSegment 同步登记 inflight）；兜底为纯等待
      return promise.then(() => {});
    }

    const client = { res, headerSent: false, paused: false, done: false, firstByteMs: 0 };
    inflight.streamers++;
    // 先登记到广播列表，确保上游 'data' 循环的背压判断包含本客户端；
    // 当前是同步代码、data 事件不会在补发过程中插入，因此无重复发送风险。
    inflight.clients.push(client);

    // 同步补发挂载前已到达的数据块（catch-up）：
    // 常见于首载 warmPrefetch 已先发起、播放器随后请求同片的情况。若不补发，
    // 新客户端只会收到挂载之后的字节，得到截断分片而播放失败。
    const sendHeaderForClient = () => {
      if (client.headerSent) return;
      client.headerSent = true;
      res.writeHead(200, {
        'Content-Type': inflight.contentType || 'video/mp2t',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache',
      });
      client.firstByteMs = Date.now() - inflight.startedAt;
      const catchupBytes = inflight.chunks.reduce((n, c) => n + c.length, 0);
      log('info', '分片首包到达 session=' + this.id,
        { key: shortKey(key), ttfbMs: client.firstByteMs,
          catchupBytes, shared: inflight.clients.length > 1 });
    };
    if (inflight.chunks.length > 0) {
      sendHeaderForClient();
      for (const c of inflight.chunks) {
        if (client.done) break;
        if (!res.write(c)) {
          client.paused = true;
          res.once('drain', () => {
            client.paused = false;
            // 补发期间的 drain 也要尝试恢复上游（上游可能因本客户端背压而暂停）
            if (inflight.upstream && !inflight.clients.some((x) => x.paused)) {
              try { inflight.upstream.resume(); } catch {}
            }
          });
        }
      }
    }

    // 注册断开处理：必须在 await 之前挂上，避免漏监听
    const removeClient = () => {
      if (client.done) return;
      client.done = true;
      const idx = inflight.clients.indexOf(client);
      if (idx >= 0) inflight.clients.splice(idx, 1);
      inflight.streamers = Math.max(0, inflight.streamers - 1);
      // 没有其它播放器在看了：立即中止上游，避免切台后继续白下整片（省带宽/防限流）
      if (inflight.streamers === 0 && inflight.upstream && !inflight.finished) {
        inflight.aborted = true;
        try { inflight.upstream.destroy(); } catch {}
        this.streaming.delete(key);
      }
    };
    res.on('close', removeClient);

    return new Promise((resolve, reject) => {
      promise.then(() => {
        if (!client.done) {
          client.done = true;
          resolve({ bytes: inflight.bytes, firstByteMs: client.firstByteMs });
        }
      }).catch((e) => {
        removeClient();
        reject(e);
      });
    });
  }

  // 分片失败重试：2 次重试(间隔500ms) + 刷新索引 + 1 次重试
  async fetchSegmentWithRetry(url) {
    const key = segKey(url);
    let lastErr;
    for (let attempt = 0; attempt <= config.segRetry; attempt++) {
      try {
        return await this.fetchSegment(url, false);
      } catch (e) {
        lastErr = e;
        log('warn', '分片失败 session=' + this.id + ' attempt=' + (attempt + 1),
          { key: shortKey(key), type: classifyError(e), error: e.message });
        if (attempt < config.segRetry) await sleep(config.segRetryIntervalMs);
      }
    }
    // 刷新最新索引后再试一次
    try {
      await this.refresh();
      const fresh = this.lastSegs.find((u) => segKey(u) === key);
      if (fresh && fresh !== url) {
        log('info', '索引更新后重试分片 session=' + this.id, { key: shortKey(key) });
        return await this.fetchSegment(fresh, false);
      }
    } catch (e) {
      log('error', '重试前刷新索引失败 session=' + this.id, { error: e.message });
    }
    throw lastErr || new Error('segment fetch failed');
  }

  // 连续失败自适应：不清缓存、不切模式，仅记录并退避，避免在源站抖动时持续打爆回源。
  // 后续成功会自动把 consecutiveFail 归零。
  noteFailure() {
    this.consecutiveFail++;
    if (this.consecutiveFail >= 3) {
      log('warn', '分片连续失败，短暂退避后继续重试 session=' + this.id,
        { consecutiveFail: this.consecutiveFail, channel: this.chan.name || '' });
    }
  }
  noteSuccess() { this.consecutiveFail = 0; }

  destroy({ closeClients = false } = {}) {
    this.destroyed = true;
    CACHE_STATE.bytes = Math.max(0, CACHE_STATE.bytes - this.cacheBytes);
    this.segs.clear();
    this.order = [];
    this.cacheBytes = 0;
    for (const [key, inf] of this.streaming) {
      inf.aborted = true;
      // 释放已缓冲的字节：旧版只 destroy 上游，chunks 要等 GC，几百 MB 的大分片会长期驻留
      try { inf.chunks.length = 0; } catch {}
      try { inf.upstream && inf.upstream.destroy(); } catch {}
      if (closeClients) {
        // stalled 自动恢复：主动断开挂死的播放器连接，触发播放器重连重建会话
        for (const c of inf.clients || []) {
          try { c.res && c.res.destroy(); } catch {}
        }
      }
      try { inf.reject(new Error('session-destroyed')); } catch {}
      this.streaming.delete(key);
    }
    this.streaming.clear();
    this._prefQueue = [];
    // 旧版漏清这些引用：会话虽已从 sessions 删除，字符串/键集合仍可能被别处引用而驻留
    try { this.badKeys && this.badKeys.clear(); } catch {}
    this.lastSegs = null;
    this.playlistRaw = null;
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function shortKey(k) { return k.length > 48 ? '…' + k.slice(-46) : k; }

// 分片稳定标识：用 pathname（去掉查询串中的动态 token/时间戳/签名），
// 让带时效参数的同一分片在不同请求间能命中缓存。path 为空时回退到完整 URL。
function segKey(url) {
  try {
    const u = new URL(url, 'http://x');
    return u.pathname || url;
  } catch {
    return url;
  }
}

// 把 IPv4-mapped IPv6 地址（双栈监听下 ::ffff:1.2.3.4）还原成 IPv4，
// 否则会被误判成 IPv6 线路、且 IP 显示带 ::ffff: 前缀。
function normalizeIp(ip) {
  if (!ip) return '';
  let s = String(ip).trim();
  if (s.startsWith('::ffff:')) s = s.slice(7);
  // 去掉 IPv6 字面量方括号
  s = s.replace(/^\[|\]$/g, '');
  return s;
}

// 判断是否为真实 IPv6 地址（排除 IPv4 与 IPv4-mapped）
function isIPv6(ip) {
  const s = normalizeIp(ip);
  return s.includes(':') && !/^\d+\.\d+\.\d+\.\d+$/.test(s);
}

// 是否为内网/本机地址（用于 XFF 真实客户端判定）
function isPrivateIp(ip) {
  const s = normalizeIp(ip);
  if (s === '127.0.0.1' || s === '::1' || s === 'localhost') return true;
  if (/^10\./.test(s)) return true;
  if (/^192\.168\./.test(s)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(s)) return true;
  if (/^169\.254\./.test(s)) return true;          // link-local
  if (/^fe80:/i.test(s)) return true;              // IPv6 link-local
  if (/^f[cdf][0-9a-f]{2}:/i.test(s)) return true; // IPv6 ULA
  if (/^::ffff:(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(s)) return true;
  return false;
}

// 频道台标：优先用源自带 logo；否则按频道名拼 Gitee 台标库（用户提供的 SXYD.m3u 使用同一套命名）。
// 中文/特殊字符做 URL 编码，空格等统一处理。返回空串表示无台标，前端用占位。
function logoForChannel(chan) {
  if (!chan) return '';
  if (chan.logo) return chan.logo;
  const name = (chan.name || chan.tvgName || '').trim();
  if (!name) return '';
  return 'https://gitee.com/sxlgys/logo/raw/master/' + encodeURIComponent(name) + '.png';
}

// 客户端 IP 归属地：无离线 IP 库时做网络位置归类（内网/本机/公网），避免显示空白。
// 不做外部网络查询，避免把观众 IP 发给第三方；后续可在 DATA_DIR 放离线库扩展。
function ipLocation(ip) {
  if (!ip) return '';
  const s = normalizeIp(ip);
  if (s === '127.0.0.1' || s === '::1') return '本机';
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [parseInt(m[1], 10), parseInt(m[2], 10)];
    if (a === 10) return '内网';
    if (a === 172 && b >= 16 && b <= 31) return '内网';
    if (a === 192 && b === 168) return '内网';
    if (a === 169 && b === 254) return '内网(链路本地)';
    return '外网';
  }
  if (s.startsWith('fe80:')) return '内网(IPv6链路本地)';
  if (s.includes(':')) return '外网(IPv6)';
  return '外网';
}

// 客户端真实 IP（规范化）
function clientIp(req) {
  // 反向代理 / FRP / fnOS 网关会在本机回连到服务，真实客户端 IP 需从转发头取。
  // X-Forwarded-For 可能是 "client, proxy1, proxy2"，取第一个非内网的公网/真实地址。
  const raw = [];
  const xff = req.headers['x-forwarded-for'];
  if (xff) raw.push(...xff.toString().split(','));
  const xr = req.headers['x-real-ip'];
  if (xr) raw.push(xr.toString());
  const norm = raw.map(v => normalizeIp(v)).filter(Boolean);
  // 1) 优先返回转发头里的公网 IP（FRP/反代透传的真实外网客户端）
  for (const ip of norm) {
    if (ip === '127.0.0.1' || ip === '::1') continue;
    if (isPrivateIp(ip)) continue;
    return ip;
  }
  // 2) 其次返回转发头里的内网 IP（本机 fnOS 网关/FRP 回连时，socket 是 127.0.0.1，
  //    真实客户端其实在 X-Forwarded-For 里，比如 192.168.31.1）
  for (const ip of norm) {
    if (ip !== '127.0.0.1' && ip !== '::1') return ip;
  }
  // 3) 最后才用 TCP 对端地址（直连场景）
  return normalizeIp(req.socket?.remoteAddress || '');
}

// 终端类型识别（细分：内置播放器 / TV / 手机(安卓/鸿蒙/iOS) / 浏览器(Win/Mac/Linux) / 播放器内核）
function detectTerminal(req) {
  const ua = (req && req.headers && req.headers['user-agent'] || '').toString();
  if (!ua) return '未知';
  const lc = ua.toLowerCase();
  // 1) 独立播放器内核
  if (/vlc|libvlc|mpv|ffplay|ffmpeg|iina|potplayer|infuse|kodi|gses|nplayer|mxplayer|Dalvik/i.test(ua)) return '独立播放器';
  // 2) TV / 盒子 / 大屏（Android TV、鸿蒙 TV、Apple TV、WebOS 等）。
  //    注意：飞牛手机 APP 的 UA 可能也含 Android，必须先于「手机飞牛APP」之外的安卓判断；
  //    用 TV 专属标记（AndroidTV/BRAVIA/NetRange/HbbTV 等）与缺失手机特征来识别。
  if (/smart-?tv|appletv|crkey|googletv|android ?tv|bravia|nettv|netrange|hbbtv|web0s|netcast|vidaa|hisense|skyworth|mitv|letv|harmonyos.*tv|; ?tv\b/i.test(ua) ||
      (/android/i.test(ua) && !/mobile|mobi/i.test(ua) && /tv|set-?top|box|大屏/i.test(ua))) {
    return 'TV端';
  }
  // 3) 飞牛 fnOS 客户端。桌面端为 Electron（PC客户端内置浏览器），手机端为飞牛 APP/飞牛影视 WebView。
  const isFn = /fnos|feiniu|飞牛|fnclient|trimui|trim-?ui|fnplayer/i.test(ua);
  if (isFn || /electron/i.test(ua)) {
    if (/android|harmonyos|openharmony|mobile|mobi|iphone|ipad|ipod/i.test(ua)) return '手机飞牛APP(飞牛影视)';
    return 'PC客户端内置浏览器';
  }
  // 4) 手机/平板系统浏览器或普通 APP
  if (/iphone|ipod/i.test(ua)) return 'iOS手机';
  if (/ipad/i.test(ua) || (/macintosh/i.test(ua) && /mobile\/\w+/i.test(ua))) return 'iPad';
  if (/harmonyos|openharmony|arkweb/i.test(ua)) return /mobile|mobi|phone/i.test(ua) ? '鸿蒙手机' : '鸿蒙平板';
  if (/android/i.test(ua)) {
    // 安卓但没有 TV 特征：按是否含 Mobile 区分手机/平板；移动版飞牛 APP 若未带 fnos 关键字，也归为手机APP
    if (/mobile|mobi/i.test(ua)) return '安卓手机';
    return '安卓平板';
  }
  // 5) 桌面浏览器
  if (/windows/i.test(ua)) return 'Windows浏览器';
  if (/macintosh|mac os x/i.test(ua)) return 'Mac浏览器';
  if (/linux/i.test(ua)) return 'Linux浏览器';
  // 6) HTTP 客户端
  if (/okhttp|dalvik|dart|go-http|python-requests|curl|wget|axios|node-fetch/i.test(ua)) return 'HTTP客户端';
  void lc;
  return '其他';
}

// 线路识别：以播放列表路径（/m3u/inner|ipv6|frp）为权威来源；
// 兜底时用 Host 与客户端 IP 判断。注意必须用 normalizeIp 排除 ::ffff: 误判。
function detectLine(req, ip) {
  // 优先：由调用方从路由 /m3u/{kind} 或 ?line= 查询参数传入（权威）
  if (req && req._xteLine) return req._xteLine;
  if (req) {
    try {
      const u = new URL(req.url, 'http://x');
      const ql = u.searchParams.get('line');
      if (ql && /^(inner|ipv6|frp)$/i.test(ql)) return ql.toUpperCase();
    } catch (_) {}
  }
  const host = (req.headers.host || '').toString().toLowerCase();
  if (host.includes('frp') || host.includes('proxy') || host.includes('nat')) return 'FRP';
  const h = host.split(':')[0].replace(/^\[|\]$/g, '');
  if (h.includes(':')) return 'IPv6';
  // 客户端真实 IP 是 IPv6 才算 IPv6 链路；IPv4-mapped 已被 normalizeIp 还原，不会误判
  if (ip && isIPv6(ip)) return 'IPv6';
  return '内网';
}

const sessions = new Map(); // channelUrl -> SegmentSession

// 全局分片缓存淘汰：所有会话合计超过 globalCacheMB 时，跨会话按「最久未使用」淘汰，
// 直到降到上限的 80%。旧版只有每会话 96MB 的上限，N 路会话叠加无上限。
function trimGlobalCache() {
  const limit = (config.globalCacheMB > 0 ? config.globalCacheMB : 192) * 1024 * 1024;
  if (CACHE_STATE.bytes <= limit) return 0;
  const items = [];
  for (const s of sessions.values()) {
    if (s.destroyed) continue;
    for (const [key, it] of s.segs) items.push({ s, key, at: (it && it.at) || 0, len: (it && it.buffer) ? it.buffer.length : 0 });
  }
  items.sort((a, b) => a.at - b.at);
  const target = Math.floor(limit * 0.8);
  let freed = 0;
  for (const it of items) {
    if (CACHE_STATE.bytes <= target) break;
    it.s.evict(it.key);
    freed += it.len;
  }
  return freed;
}

function getOrCreateSession(channelUrl, chan) {
  let s = sessions.get(channelUrl);
  if (!s) {
    s = new SegmentSession(channelUrl, chan);
    sessions.set(channelUrl, s);
    log('info', '会话创建 session=' + s.id, { channel: (chan && chan.name) || '' });
  }
  return s;
}

// 当前正在被真实观众观看的会话数（20s 窗口内有 m3u8/分片请求）。
// 用于多路并发时关闭后台预取，把出口带宽全部让给实时流（见 prefetchMaxViewers）。
function countActiveViewers() {
  const now = Date.now();
  const win = config.activeWindowMs || 20000;
  let n = 0;
  for (const s of sessions.values()) {
    if (!s.destroyed && (now - s.lastClientAt) < win) n++;
  }
  return n;
}

// 会话回收：以「真实观众活动」(lastClientAt) 为准，而非 activeAt（后者会被后台
// refresh/prefetch 自身刷新，导致切台后僵尸会话长期驻留、抢占带宽）。
function reapSessions() {
  const now = Date.now();
  const win = config.activeWindowMs || 20000;
  // stalled 自动恢复：有连接挂着(active>0)但长时间没有任何分片送达（播放器已卡死/
  // 弱网读不动、TCP 却未断开），普通回收因 active>0 永远不会触发，会让这种「假活」
  // 会话死占内存与缓冲数十分钟。超过阈值即强制销毁并断开挂死的客户端连接，
  // 触发播放器重连重建会话。阈值取 60s（≈6 个分片时长），正常播放不会命中。
  const stalledLimit = (config.stalledRecoverMs > 0 ? config.stalledRecoverMs : 60000);
  for (const [url, s] of sessions) {
    const idleMs = now - s.lastClientAt;
    if (idleMs > win && s.active <= 0) {
      log('info', '会话回收（观众已离开） session=' + s.id,
        { idleMs, active: s.active, buffered: s.segs.size });
      s.destroy();
      sessions.delete(url);
      continue;
    }
    if (s.active > 0 && s.lastSegServedAt && s.targetDuration > 0) {
      const noSegMs = now - s.lastSegServedAt;
      if (noSegMs > stalledLimit) {
        log('warn', '会话长期 stalled，自动断开以触发播放器重连 session=' + s.id,
          { channel: (s.chan && s.chan.name) || '', noSegMs, active: s.active,
            buffered: s.segs.size, terminal: s.terminal, ip: s.clientIp,
            memMB: Math.round(process.memoryUsage().rss / 1024 / 1024) });
        s.destroy({ closeClients: true });
        sessions.delete(url);
        continue;
      }
    }
    // v5.2.2 僵尸会话兜底：旧逻辑只在「active<=0」或「lastSegServedAt 有值」时回收，
    // 于是 active>0 且从未送达过分片的会话（播放器连上就挂死）永远不会被回收；
    // 它又被汇总日志判为「不可见」而不留痕，能挂一整夜持续吃内存。
    // 判定用「最后一次真实活动」：客户端请求 / 分片送达 / 在途下载还有数据在流，
    // 三者取最新——正常慢速播放大分片（4K 54MB 慢慢下）不会被打断，纯挂死连接才会命中。
    let lastInflightAt = 0;
    for (const inf of s.streaming.values()) {
      if (inf && inf.lastDataAt > lastInflightAt) lastInflightAt = inf.lastDataAt;
    }
    const lastAny = Math.max(s.lastClientAt || 0, s.lastSegServedAt || 0, lastInflightAt);
    if (now - lastAny > stalledLimit) {
      log('warn', '会话长时间无任何活动（疑似挂死连接），强制回收 session=' + s.id,
        { channel: (s.chan && s.chan.name) || '', idleMs: now - lastAny, active: s.active,
          buffered: s.segs.size, streaming: s.streaming.size,
          memMB: Math.round(process.memoryUsage().rss / 1024 / 1024) });
      s.destroy({ closeClients: true });
      sessions.delete(url);
      continue;
    }
  }
}
setInterval(reapSessions, 8000).unref?.();

// 在途分片清扫（v5.2.2）：无数据过久（inflightStallMs）或存活过久（maxInflightMs）的分片
// 一律中止并释放缓冲。这是「分片 URL 实际是永不结束的流 / 源站挂住不收尾」这类场景的最后一道闸。
function sweepInflight() {
  const now = Date.now();
  const stallMs = config.inflightStallMs > 0 ? config.inflightStallMs : 20000;
  const maxAge = config.maxInflightMs > 0 ? config.maxInflightMs : 180000;
  for (const s of sessions.values()) {
    if (s.destroyed || !s.streaming.size) continue;
    for (const [key, inf] of s.streaming) {
      if (!inf || inf.finished || inf.aborted) continue;
      const idle = now - (inf.lastDataAt || inf.startedAt || now);
      const age = now - (inf.startedAt || now);
      // v5.2.10：直播型连接（无 Content-Length 的 FLV/MP4 直播）没有「结束」这一说，
      // 只按停滞判死，不能按年龄判死，否则每次存活到 maxInflightMs 就被自己掐断。
      if (idle > stallMs || (age > maxAge && !inf.live)) {
        log('warn', '在途分片超时中止 session=' + s.id,
          { key: shortKey(key), reason: idle > stallMs ? 'stall' : 'age', idleMs: idle, ageMs: age,
            bytes: inf.bytes, clients: (inf.clients || []).length,
            memMB: Math.round(process.memoryUsage().rss / 1024 / 1024) });
        if (typeof inf.aborter === 'function') inf.aborter('inflight-timeout');
        else {
          inf.aborted = true;
          try { inf.chunks.length = 0; } catch {}
          try { inf.upstream && inf.upstream.destroy(); } catch {}
          s.streaming.delete(key);
          try { inf.reject(new Error('inflight-timeout')); } catch {}
        }
      }
    }
  }
}
setInterval(sweepInflight, 5000).unref?.();

// 内存快照：把「堆内 / 堆外 / 在途缓冲 / 缓存 / 会话数」分开统计，便于一眼看出是谁吃的内存。
function memSnapshot() {
  const m = process.memoryUsage();
  let inflightBytes = 0, inflightCount = 0;
  for (const s of sessions.values()) {
    if (s.destroyed) continue;
    for (const inf of s.streaming.values()) {
      inflightBytes += inf.bytes || 0;
      inflightCount++;
    }
  }
  return {
    rssMB: Math.round(m.rss / 1024 / 1024),
    heapMB: Math.round(m.heapUsed / 1024 / 1024),
    extMB: Math.round((m.external || 0) / 1024 / 1024),
    abMB: Math.round((m.arrayBuffers || 0) / 1024 / 1024),
    sessions: sessions.size,
    inflightCount,
    inflightMB: Math.round(inflightBytes / 1024 / 1024),
    cacheMB: Math.round(CACHE_STATE.bytes / 1024 / 1024),
  };
}

// 内存看门狗（v5.2.2 新增）：软上限清理 → 硬上限自愈重启 → 绝对上限强制重启。
// 飞牛现网实测过 6.3GB 的 RSS（JS 堆只有 74MB）。无论剩余泄漏点在哪，
// 这里保证进程内存有硬天花板：无观众时超线立即重启（守护循环 3s 内拉起），
// 有人在看则只在绝对上限处重启，避免打断播放。
let memLastCleanupLogAt = 0;
function memWatchdogTick() {
  const soft = config.memSoftLimitMB > 0 ? config.memSoftLimitMB : 700;
  const hard = config.memHardLimitMB > 0 ? config.memHardLimitMB : 1300;
  const force = config.memForceLimitMB > 0 ? config.memForceLimitMB : 2600;
  const snap = memSnapshot();
  if (snap.rssMB <= soft) return;
  let freed = 0;
  for (const s of sessions.values()) {
    if (s.destroyed || s.hasRecentViewer()) continue;
    const before = CACHE_STATE.bytes;
    for (const key of Array.from(s.segs.keys())) s.evict(key);
    freed += before - CACHE_STATE.bytes;
  }
  trimGlobalCache();
  sweepInflight();
  const after = memSnapshot();
  // 日志节流：RSS 长期停在软上限之上时，2 分钟才记一条，避免刷屏
  const nowMs = Date.now();
  if (nowMs - memLastCleanupLogAt > 120000) {
    memLastCleanupLogAt = nowMs;
    log(snap.rssMB > hard ? 'warn' : 'info', '内存超过软上限，已清理空闲缓存',
      Object.assign({}, after, { freedCacheMB: Math.round(freed / 1024 / 1024), softLimit: soft }));
  }
  if (after.rssMB > force) {
    log('error', '内存超过绝对上限，立即重启进程以保护系统', Object.assign({}, after, { limit: force }));
    setTimeout(() => process.exit(1), 300);
    return;
  }
  if (after.rssMB > hard) {
    const viewers = countActiveViewers();
    if (viewers === 0) {
      log('warn', '内存超过硬上限且当前无观众，自动重启进程（守护循环 3s 内拉起）',
        Object.assign({}, after, { limit: hard }));
      setTimeout(() => process.exit(0), 300);
    } else {
      log('warn', '内存超过硬上限但仍有 ' + viewers + ' 位观众在观看，暂不重启',
        Object.assign({}, after, { limit: hard, viewers }));
    }
  }
}
setInterval(memWatchdogTick, 15000).unref?.();

// 周期性内存诊断日志：空闲时也记录，下次再出现异常增长可直接对照时间线。
setInterval(() => {
  log('info', '内存诊断', memSnapshot());
}, (config.memDiagIntervalMs > 0 ? config.memDiagIntervalMs : 300000)).unref?.();

// 活跃直播会话后台保活：周期性刷新索引，让播放器拿到最新清单。
// v4.1.1：refresh 内部已有节流（refreshMinIntervalMs），保活只负责维持索引新鲜，
// 不再主动预取——分片由「播放器请求命中后 prefetchAhead」和「首载 warmPrefetch」驱动，
// 避免空闲时无意义地持续回源下载大分片导致被 CDN 限流。
function keepAliveTick() {
  for (const s of sessions.values()) {
    if (s.destroyed) continue;
    // 只对「最近还有观众在看」的会话刷新索引（20s 窗口）。切台后无人观看的频道
    // 立即停止后台回源，把出口带宽让给当前频道，避免多频道并发下载大分片互相抢速、
    // 也降低被源站 CDN 限流的概率。
    if (!s.hasRecentViewer()) continue;
    s.refresh().catch(() => {});
  }
}
setInterval(keepAliveTick, config.keepAliveIntervalMs || 4000).unref?.();

// 每 30s 输出一次播放状态汇总：逐频道列出缓冲/命中/失败，以及内存占用。
// 用于长时播放时从日志判断是回源慢、被限流，还是内存/缓冲异常。
setInterval(() => {
  if (!sessions.size) return;
  const mem = process.memoryUsage();
  const rows = [];
  let totBuf = 0, totHit = 0, totMiss = 0, totPre = 0, totFail = 0;
  const now = Date.now();
  let shown = 0;
  for (const s of sessions.values()) {
    if (s.destroyed) continue;
    const buf = s.segs.size;
    const state = s.playState();
    const sinceClient = Math.round((now - s.lastClientAt) / 1000);
    // 汇总只展示「正在播放/疑似卡顿/出错」或最近有观众的会话，纯后台僵尸会话不刷屏
    const visible = s.active > 0 || sinceClient <= 120 || state === 'error';
    if (!visible) continue;
    shown++;
    totBuf += buf; totHit += s.stats.hit; totMiss += s.stats.miss;
    totPre += s.stats.prefetched; totFail += s.stats.fail;
    rows.push({
      channel: (s.chan && s.chan.name) || '',
      sid: s.id,
      state,
      line: s.line || '',
      ip: s.clientIp || '',
      loc: ipLocation(s.clientIp),
      terminal: s.terminal,
      active: s.active,
      sinceClientSec: sinceClient,
      buffered: buf,
      seq: s.mediaSeq,
      hit: s.stats.hit, miss: s.stats.miss, pre: s.stats.prefetched,
      fail: s.stats.fail, bad: s.badKeys.size,
      refreshFails: s.refreshFails || 0,
      lastErr: s.lastErrAt ? (s.lastErrMsg + '(' + Math.round((now - s.lastErrAt) / 1000) + 's前)') : '',
    });
  }
  if (!shown) return;
  log('info', '播放状态汇总 activeSessions=' + shown + '/' + sessions.size,
    { memRSS_MB: Math.round(mem.rss / 1024 / 1024), memHeap_MB: Math.round(mem.heapUsed / 1024 / 1024),
      buffered: totBuf, hit: totHit, miss: totMiss, prefetched: totPre, fail: totFail,
      dlActive: DOWNLOAD_SCHED.activeCount(), dlQueued: DOWNLOAD_SCHED.queued(),
      globalKbps: DOWNLOAD_SCHED.kbps(),
      channels: rows });
}, 30000).unref?.();

// ---------------------------------------------------------------------------
// 源管理：加载 M3U（远程 URL 或本地文件），解析频道
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// v5.2.12：本地源路径白名单（商店审核：本地播放源路径可读取 /etc/passwd，
// 且接受 /tmp、/、./，未限制在 /vol*）
//
// 规则：只允许「绝对路径」且落在下列根之内，做 realpath 校验防软链逃逸：
//   ① /vol<N>/（fnOS 的存储卷，用户自己的 m3u 一般放这里）
//   ② DATA_DIR（本应用数据目录，上传/粘贴的文件落在这里）
//   ③ XTE_LOCAL_SOURCE_ROOTS（冒号分隔，进阶用户显式放行）
// 明确拒绝：相对路径、含 .. 的路径、/etc /tmp /proc /root /var 等系统目录。
// **不要放宽成「任意路径可读」**，否则商店会再次驳回。
// ---------------------------------------------------------------------------
const LOCAL_SOURCE_EXTRA_ROOTS = (process.env.XTE_LOCAL_SOURCE_ROOTS || '')
  .split(':').map((x) => x.trim()).filter(Boolean);
function localSourceRoots() {
  // v5.2.13：不再放行裸 '/vol'（商店文档明确「不能仅用 startsWith('/vol') 判断」），
  // 只认 /vol1~/vol20 这类具体卷根 + 自身数据目录（+ 部署方显式追加的根）。
  const roots = [];
  for (let i = 1; i <= 20; i++) roots.push('/vol' + i);
  roots.push(DATA_DIR);
  return roots.concat(LOCAL_SOURCE_EXTRA_ROOTS);
}
function localPathAllowed(rawPath) {
  const p = String(rawPath || '').trim();
  if (!p) return { ok: false, reason: '路径为空' };
  if (!p.startsWith('/')) return { ok: false, reason: '必须是绝对路径（相对路径一律拒绝）' };
  if (p.split('/').includes('..')) return { ok: false, reason: '路径不能包含 ..' };
  if (/[\u0000-\u001f]/.test(p)) return { ok: false, reason: '路径包含非法控制字符' };
  // 编码绕过：本服务不对路径做百分号解码，但显式拒绝形如 %2e%2e%2f 的穿越写法，
  // 避免将来有人在链路上加了 decodeURIComponent 就复活成漏洞（文档「不支持的编码应拒绝」）。
  {
    const dec = p.replace(/%([0-9a-fA-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
    if (dec !== p && (dec.split('/').includes('..') || dec.includes('\0'))) {
      return { ok: false, reason: '路径包含非法编码' };
    }
  }
  let real;
  try {
    real = fs.realpathSync(p);
  } catch (e) {
    return { ok: false, reason: '文件不存在或无法访问：' + e.code };
  }
  const roots = localSourceRoots().map((r) => {
    try { return fs.realpathSync(r); } catch { return r; }
  });
  // 按完整目录边界比对（/vol1/share-other 不会被 /vol1/share 放行；/volume-fake 也不会命中 /volN）
  const hit = roots.find((r) => {
    const base = r.endsWith('/') ? r.slice(0, -1) : r;
    return base && (real === base || real.startsWith(base + '/'));
  });
  if (!hit) return { ok: false, reason: '只允许 /vol1~/vol20 或应用数据目录下的文件' };
  let st;
  try { st = fs.lstatSync(real); } catch (e) { return { ok: false, reason: '无法读取：' + e.code }; }
  if (st.isSymbolicLink()) return { ok: false, reason: '不允许符号链接' };
  if (!st.isFile()) return { ok: false, reason: '不是普通文件' };
  if (st.size > 32 * 1024 * 1024) return { ok: false, reason: '文件过大（上限 32MB）' };
  return { ok: true, path: real };
}

async function refreshSource(src) {
  const startedAt = Date.now();
  try {
    let text;
    if (src.type === 'local') {
      const chk = localPathAllowed(src.url);
      if (!chk.ok) throw new Error('本地源路径不被允许：' + chk.reason);
      text = fs.readFileSync(chk.path, 'utf8');
    } else {
      const buf = await fetchText(src.url, {
        'User-Agent': 'Mozilla/5.0 (XTE-IPTV/4.0)',
      });
      text = buf.toString('utf8');
    }
    const parsedSegs = parseM3U(text);
    // v5.2.3：跳过用户已删除（屏蔽）的地址，避免刷新后「死频道又回来了」
    const blockedSet = blockedUrlSet();
    const segs = blockedSet.size ? parsedSegs.filter((s) => !blockedSet.has(String(s.url || '').trim())) : parsedSegs;
    const skippedByBlock = parsedSegs.length - segs.length;
    const newChannels = segs.map((seg, i) => ({
      id: crypto.createHash('sha1')
        .update(src.id + '|' + seg.url + '|' + i).digest('hex').slice(0, 16),
      sourceId: src.id,
      name: (seg.attrs.tvgName || seg.attrs.title || '频道' + (i + 1)).trim(),
      tvgId: seg.attrs.tvgId || '',
      tvgName: seg.attrs.tvgName || seg.attrs.title || '',
      logo: seg.attrs.logo || '',
      group: seg.attrs.group || '',
      url: seg.url.trim(),
      enabled: true,
    }));

    // 合并：保留用户对同 URL 频道的编辑（名称/台标/分组/启用状态等）
    const byUrl = new Map();
    for (const c of channels) byUrl.set(c.url, c);
    const merged = newChannels.map((nc) => {
      const old = byUrl.get(nc.url);
      if (old) {
        return Object.assign({}, nc, {
          id: old.id,
          name: old.name || nc.name,
          tvgId: old.tvgId || nc.tvgId,
          tvgName: old.tvgName || nc.tvgName,
          logo: old.logo || nc.logo,
          group: old.group || nc.group,
          enabled: old.enabled !== false,
        });
      }
      return nc;
    });

    // 替换属于该 source 的频道，追加其它 source 的
    channels = channels.filter((c) => c.sourceId !== src.id).concat(merged);
    // 去重（同 URL 保留一个）
    const seen = new Set();
    channels = channels.filter((c) => {
      if (seen.has(c.url)) return false;
      seen.add(c.url); return true;
    });

    src.lastRefreshAt = Date.now();
    src.channelCount = newChannels.length;
    src.error = '';
    invalidateGroups();   // 频道集合变了，多源分组缓存作废
    persistSources();
    persistChannels();
    log('info', '源刷新完成 ' + src.name,
      { count: newChannels.length, skippedByBlock, costMs: Date.now() - startedAt });
    return { count: newChannels.length, skippedByBlock };
  } catch (e) {
    src.error = humanizeSourceError(e, src.url);
    src.lastRefreshAt = Date.now();
    persistSources();
    log('error', '源刷新失败 ' + src.name, { type: classifyError(e), error: e.message, hint: src.error });
    throw e;
  }
}

async function refreshAllSources() {
  const enabled = sources.filter((s) => s.enabled !== false);
  for (const s of enabled) {
    try { await refreshSource(s); } catch {}
  }
}

// 自动刷新定时器
let refreshTimer = null;
function scheduleAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  const min = config.refreshIntervalMin || 0;
  if (min > 0) {
    refreshTimer = setInterval(() => { refreshAllSources().catch(() => {}); }, min * 60 * 1000);
    refreshTimer.unref?.();
  }
}
scheduleAutoRefresh();


// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 管理 API
// ---------------------------------------------------------------------------
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 5 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(data));
}

function sendText(res, code, contentType, text, extraHeaders) {
  res.writeHead(code, Object.assign({
    'Content-Type': contentType,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache',
  }, extraHeaders || {}));
  res.end(text);
}

function urlParse(reqUrl) {
  const u = new URL(reqUrl, 'http://localhost');
  const query = {};
  for (const [k, v] of u.searchParams) query[k] = v;
  return { pathname: u.pathname, query };
}

// ---------------------------------------------------------------------------
// v5.2.3 频道质量检测（后台任务 + 进度轮询）
//   背景：一份几百上千条的直播源里，常见「上游已下线 / 需登录 / 防盗链」的死频道，
//   也有「能出画但慢得要命」的弱源。电视上点到死频道就是转圈，点到弱源就是一直卡。
//   判定分三级（v5.2.3 起不再只有「可用/不可用」）：
//     good 优秀：播放列表与首个分片都在 3s 内返回，分片体积正常
//     fair 一般：能播，但响应偏慢 / 分片过小 / 直播窗口暂时为空
//     bad  失效：取不到播放列表、返回错误页、首片 4xx/5xx、连接被重置等（附原因）
//   流程：先取播放列表（必须是真 HLS 或渐进式媒体），再试拉第一个分片前 2KB；
//   结果写入 check.json，重启后频道列表仍能显示质量徽标。
// ---------------------------------------------------------------------------
const CHANNEL_CHECK = {
  running: false, total: 0, done: 0, ok: 0, fair: 0, bad: [], startedAt: 0, finishedAt: 0,
  disableBad: false, concurrency: 8, aborted: false,
  quality: new Map(),   // id -> { state, reason, ms, segMs, bytes, kbps, kind, at }
  qualityAt: 0,
};

// 启动时恢复上一次的检测结果（只用于展示，不影响播放）
(function restoreLastCheck() {
  const saved = loadJson(CHECK_FILE, null);
  if (saved && Array.isArray(saved.results)) {
    for (const row of saved.results) {
      if (Array.isArray(row) && row[0] && row[1]) CHANNEL_CHECK.quality.set(row[0], row[1]);
    }
    CHANNEL_CHECK.qualityAt = Number(saved.at) || 0;
    recountQuality();
    log('info', '已载入上次质量检测结果', {
      channels: CHANNEL_CHECK.quality.size, at: CHANNEL_CHECK.qualityAt,
      good: CHANNEL_CHECK.ok, fair: CHANNEL_CHECK.fair, bad: CHANNEL_CHECK.bad.length,
    });
  }
})();

function persistCheckResult() {
  CHANNEL_CHECK.qualityAt = CHANNEL_CHECK.finishedAt || Date.now();
  try {
    saveJson(CHECK_FILE, { at: CHANNEL_CHECK.qualityAt, results: [...CHANNEL_CHECK.quality.entries()].slice(0, 8000) });
  } catch {}
}

// 用「当前频道表」重算质量分布：进程重启后恢复计数、删除频道后去掉虚高的失效数
function recountQuality() {
  if (CHANNEL_CHECK.running) return;
  const nameOf = new Map(channels.map((c) => [c.id, c.name || c.url || c.id]));
  let good = 0, fair = 0;
  const badList = [];
  for (const [id, r] of CHANNEL_CHECK.quality) {
    if (!nameOf.has(id)) continue;   // 已删除的频道不计入
    if (r.state === 'good') good++;
    else if (r.state === 'fair') fair++;
    else badList.push({ id, name: nameOf.get(id), reason: r.reason || '不可用', ms: r.ms || 0 });
  }
  CHANNEL_CHECK.ok = good;
  CHANNEL_CHECK.fair = fair;
  CHANNEL_CHECK.bad = badList;
  CHANNEL_CHECK.total = good + fair + badList.length;
}

// 按源汇总质量（源管理页显示「可用率」，一眼看出整条源还值不值得留）
function qualityBySource() {
  const map = new Map();
  for (const c of channels) {
    const r = CHANNEL_CHECK.quality.get(c.id);
    if (!r) continue;
    const sid = c.sourceId || '';
    let s = map.get(sid);
    if (!s) { s = { sourceId: sid, checked: 0, good: 0, fair: 0, bad: 0 }; map.set(sid, s); }
    s.checked++;
    if (r.state === 'good') s.good++;
    else if (r.state === 'fair') s.fair++;
    else s.bad++;
  }
  const out = [];
  for (const [sid, s] of map) {
    const src = sources.find((x) => x.id === sid);
    s.name = src ? src.name : (sid || '未知源');
    s.okRate = s.checked ? Math.round(((s.good + s.fair) / s.checked) * 100) : 0;
    out.push(s);
  }
  return out;
}

// ==================== 多源优选（v5.2.4） ====================
// 同一个频道在多个源里都有条目（CCTV1 大苏打一份、大苏打的再一份，码率/稳定性各不相同）。
// 这里把「归一化后同名」的频道聚成一组：播放列表每组只输出当前最优的那一个，
// 播放失败自动切到组内下一个可用源，也可以在频道管理页把某个源锁定（pin）。
const GROUPS_FILE = path.join(DATA_DIR, 'groups.json');
const GROUP_PREF = Object.assign(
  { enabled: true, dedupe: true, autoFailover: true, pin: {}, lastGood: {} },
  loadJson(GROUPS_FILE, {})
);
if (!GROUP_PREF.pin || typeof GROUP_PREF.pin !== 'object') GROUP_PREF.pin = {};
if (!GROUP_PREF.lastGood || typeof GROUP_PREF.lastGood !== 'object') GROUP_PREF.lastGood = {};
function persistGroups() {
  try { saveJson(GROUPS_FILE, GROUP_PREF); } catch (e) { log('warn', '保存多源优选配置失败', { error: e.message }); }
}
const GROUP_RUNTIME = new Map();   // groupKey -> { currentId, switchedAt, from, reason }
const groupFail = new Map();       // channelId -> { count, at, reasons: [...] }
const GROUP_THRESHOLD = 2;         // 窗口内失败达到该次数就切换
const GROUP_FAIL_WINDOW = 180000;  // 失败计数窗口 3 分钟
// v5.2.9 防抖：现网 CCTV1 在 1 小时内被自动切了 21 次（两个源互相弹），每次切换都会让播放器
// 重新拉清单、重建会话 → 「隔一会卡一下」。三个闸门：①网络类抖动不当成确定性故障（要 2 次才切）；
// ②切完 90 秒内不再切（给新源验证时间）；③切过去 2 次都立刻失败就静音该组 10 分钟，回到原源。
const GROUP_COOLDOWN_MS = 90000;   // 切换后冷却期
const GROUP_MUTE_MS = 600000;      // 反复失败后的静音期
const GROUP_MAX_HOPS = 2;          // 冷却期内允许的连续切换次数上限
const groupMute = new Map();       // groupKey -> { until, reason }
const groupHops = new Map();       // groupKey -> { count, at }

// 频道名归一：全角转半角、去括号、剥清晰度/线路后缀、去标点空白、小写
// CCTV1 / CCTV1高清 / CCTV-1 / ＣＣＴＶ1 → cctv1；北京卫视4K / 北京卫视 → 北京卫视
const QUALITY_WORD_RE = /(超高清|超清|高清|标清|蓝光|原画|4k|8k|uhd|fhd|hd|sd|plus|备用|测试|线路\d?)/gi;
const JUNK_NAME_RE = /^(未知频道|未知|未命名|频道\d*|new|test|demo)$/i;
function normChannelName(s) {
  let t = String(s == null ? '' : s);
  t = t.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\u3000/g, ' ');
  t = t.replace(/[()\[\]{}【】（）<>《》]/g, ' ');
  t = t.replace(QUALITY_WORD_RE, ' ');
  t = t.replace(/[\s\u00b7_\-，,。.：:、|/\\*'"!?~`]+/g, '');
  return t.toLowerCase();
}
// 分组键：优先归一名（最稳，用户说的「同一个频道」就是同名），其次 tvg-id，最后退回 url（不参与聚合）
function groupKeyOf(ch) {
  if (!ch) return 'u:';
  const n = normChannelName(ch.name || ch.tvgName || '');
  if (n && n.length >= 2 && !JUNK_NAME_RE.test(n)) return 'n:' + n;
  const tid = normChannelName(ch.tvgId || ch.tvgName || '');
  if (tid && !JUNK_NAME_RE.test(tid)) return 'id:' + tid;
  return 'u:' + String(ch.url || ch.id || '');
}

let _groupRef = null, _groupVer = -1, _groupLen = -1, _groupMap = null, GROUP_GEN = 0;
function invalidateGroups() { GROUP_GEN++; }
function channelGroupMap() {
  if (_groupRef === channels && _groupVer === GROUP_GEN && _groupLen === channels.length) return _groupMap;
  const map = new Map();
  for (const c of channels) {
    const k = groupKeyOf(c);
    let g = map.get(k);
    if (!g) { g = { key: k, name: c.name || c.tvgName || c.url, members: [] }; map.set(k, g); }
    g.members.push(c);
  }
  _groupRef = channels; _groupVer = GROUP_GEN; _groupLen = channels.length; _groupMap = map;
  return map;
}
function groupOf(ch) { return ch ? (channelGroupMap().get(groupKeyOf(ch)) || null) : null; }
function isMultiGroup(g) { return !!g && g.members.length > 1; }

// 组内排序：近期失败最少 → 质量（优秀>一般>未检测>失效）→ 码率高 → 响应快 → 原始顺序
function groupMemberScore(c) {
  const q = CHANNEL_CHECK.quality.get(c.id) || null;
  let st = 1.5;
  if (q) st = q.state === 'good' ? 3 : q.state === 'fair' ? 2 : 0;
  const f = groupFail.get(c.id);
  const recentFail = f && Date.now() - f.at < 120000 ? f.count : 0;
  return { recentFail, st, kbps: (q && q.kbps) || 0, ms: (q && q.ms) || 99999 };
}
// 码率上限（0 = 不限）。返回配置值，非法值回落 6000
function bitrateCap() {
  const v = config.maxBitrateKbps;
  return (Number.isInteger(v) && v >= 0) ? v : 6000;
}
// 码率适配分：不超上限的源按码率降序（够用且最好）；超上限的源按「超出多少」降序（越接近上限越靠前）；
// 未知码率按上限的一半参与排序（既不抢高码率源，也不被无端排到最后）
// 码率打分（v5.2.9 核心）：目标不是「最高码率」，而是「客户端扛得住的最好画质」。
//   tier 0 = 达标区间（不超上限，且不低于上限的一半）；tier 1 = 不理想（超上限，或画质降级到不到一半）。
//   v 越大越好：tier0 内越接近上限越大；tier1 内「偏离上限越少」越大（超出 6828 比降到 1633 更可取）。
//   —— 现网 CCTV5 五条源是 8463/8061/7931/7592/1633，若单纯「取不超上限的最高」会选 1633（SD），
//      这里会正确地选 7592（只超 26%，画质与带宽均衡）。
function bitrateScore(kbps) {
  const cap = bitrateCap();
  if (!cap) return { tier: 0, v: kbps || 0 };
  if (!kbps) return { tier: 1, v: 0 };            // 未检测到码率：不清楚，排在两侧之间
  if (kbps <= cap) {
    if (kbps >= cap * 0.5) return { tier: 0, v: kbps };
    return { tier: 1, v: 0 - (cap - kbps) };      // 画质降级太多
  }
  return { tier: 1, v: 0 - (kbps - cap) };        // 超出上限太多也不好
}
function sortGroupMembers(g, excludeId) {
  return g.members
    .filter((c) => c.enabled !== false && c.id !== excludeId)
    .map((c, i) => ({ c, i, s: groupMemberScore(c) }))
    .sort((a, b) =>
      (a.s.recentFail - b.s.recentFail) ||
      (b.s.st - a.s.st) ||
      (bitrateScore(a.s.kbps).tier - bitrateScore(b.s.kbps).tier) ||
      (bitrateScore(b.s.kbps).v - bitrateScore(a.s.kbps).v) ||
      (a.s.ms - b.s.ms) ||
      (a.i - b.i))
    .map((x) => x.c);
}
function groupCurrent(g) {
  if (!g) return null;
  if (!isMultiGroup(g)) return g.members[0] || null;
  const pin = GROUP_PREF.pin[g.key];
  if (pin) {
    const m = g.members.find((c) => c.id === pin);
    if (m && m.enabled !== false) return m;
  }
  const rt = GROUP_RUNTIME.get(g.key);
  if (rt && rt.currentId) {
    const m = g.members.find((c) => c.id === rt.currentId);
    if (m && m.enabled !== false) return m;
  }
  const best = sortGroupMembers(g)[0] || g.members.find((c) => c.enabled !== false) || g.members[0] || null;
  if (best && !rt) GROUP_RUNTIME.set(g.key, { currentId: best.id, switchedAt: 0, reason: 'auto-init' });
  return best;
}

// 播放列表去重：每个多源组只留当前最优频道（allowAll=true 时原样输出全部源）
function dedupeChannels(list, allowAll) {
  if (allowAll || !GROUP_PREF.enabled || !GROUP_PREF.dedupe) return list;
  const map = channelGroupMap();
  const seen = new Set();
  const out = [];
  for (const c of list) {
    const g = map.get(groupKeyOf(c));
    if (!isMultiGroup(g)) { out.push(c); continue; }
    if (seen.has(g.key)) continue;
    seen.add(g.key);
    const cur = groupCurrent(g);
    if (cur) out.push(cur);
  }
  return out;
}
function groupsSummary() {
  const map = channelGroupMap();
  let multi = 0, involved = 0;
  for (const g of map.values()) { if (isMultiGroup(g)) { multi++; involved += g.members.length; } }
  return {
    enabled: !!GROUP_PREF.enabled,
    dedupe: !!GROUP_PREF.dedupe,
    autoFailover: !!GROUP_PREF.autoFailover,
    multi,
    involved,
    output: channels.length - involved + multi,
  };
}

// 故障计票：窗口内达到阈值就切到组内下一个可用源；成功播放清零
// 网络类抖动（上游抖动、IPv6 不可达、连接被重置、排队超时）不应当成「这个源坏了」，
// 否则一次抖动就换台；只有确定性问题（4xx/5xx、不是 HLS、地址格式错误）才立即切换。
const TRANSIENT_FAIL_RE = /timeout|timed? out|ECONNRESET|ECONNREFUSED|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|EPIPE|aborted|socket hang up|源站繁忙|busy|超时|被重置/i;
function noteGroupFailure(ch, reason, immediate) {
  if (!ch || !GROUP_PREF.enabled || !GROUP_PREF.autoFailover) return false;
  const g = groupOf(ch);
  if (!isMultiGroup(g)) return false;
  const now = Date.now();
  let f = groupFail.get(ch.id);
  if (!f || now - f.at > GROUP_FAIL_WINDOW) f = { count: 0, at: 0, reasons: [] };
  f.count++; f.at = now;
  f.reasons.push(String(reason || '').slice(0, 80));
  if (f.reasons.length > 3) f.reasons = f.reasons.slice(-3);
  groupFail.set(ch.id, f);
  const transient = TRANSIENT_FAIL_RE.test(String(reason || ''));
  const need = (immediate && !transient) ? 1 : GROUP_THRESHOLD;
  if (f.count < need) return false;
  const mute = groupMute.get(g.key);
  if (mute && mute.until > now) {
    if (!mute.loggedAt || now - mute.loggedAt > 60000) {
      mute.loggedAt = now;
      log('warn', '多源自动切换已暂停（该组反复切换无效）', {
        group: g.name, remainSec: Math.round((mute.until - now) / 1000), reason: mute.reason || '',
      });
    }
    return false;
  }
  const rt0 = GROUP_RUNTIME.get(g.key) || {};
  // 刚切过就让新源跑满冷却期（避免两个源来回弹）；但如果当前源已经连续失败 3 次，
  // 说明不是抖动而是真坏了，冷却期也允许再切，否则观众会对着黑屏干等 90 秒。
  if (rt0.switchedAt && now - rt0.switchedAt < GROUP_COOLDOWN_MS && f.count < 3) return false;
  if (GROUP_PREF.pin[g.key]) {
    if (f.count === need) log('warn', '多源优选已锁定该源，连续失败仍按锁定播放', { group: g.name, channel: ch.name || '', fails: f.count, reason: String(reason || '').slice(0, 80) });
    return false;
  }
  // 优先挑窗口内没失败过的源，全都有失败记录时再按评分挑，避免两个坏源来回弹
  const ranked = sortGroupMembers(g, ch.id);
  const fresh = ranked.filter((c) => {
    const cf = groupFail.get(c.id);
    return !(cf && cf.count > 0 && now - cf.at < GROUP_FAIL_WINDOW);
  });
  const next = fresh[0] || ranked[0];
  if (!next) return false;
  const rt = rt0;
  if (rt.currentId === next.id) return false;   // 已经切到它了，不重复切
  // 连续切换保护：冷却期外的短时间反复切换说明两个源都不可用，静音该组一段时间
  let hops = groupHops.get(g.key);
  if (!hops || now - hops.at > GROUP_MUTE_MS) hops = { count: 0, at: now };
  hops.count++; hops.at = now;
  groupHops.set(g.key, hops);
  if (hops.count > GROUP_MAX_HOPS) {
    groupMute.set(g.key, { until: now + GROUP_MUTE_MS, reason: '连续切换 ' + hops.count + ' 次仍失败' });
    hops.count = 0;
    log('warn', '多源自动切换已暂停（该组反复切换无效）', { group: g.name, muteMinutes: 10, reason: String(reason || '').slice(0, 80) });
    return false;
  }
  GROUP_RUNTIME.set(g.key, { currentId: next.id, switchedAt: now, from: ch.id, reason: String(reason || '').slice(0, 80) });
  GROUP_PREF.lastGood[g.key] = next.id;
  persistGroups();
  log('warn', '多源自动切换', {
    group: g.name,
    from: (ch.name || '') + ' #' + ch.id,
    to: (next.name || '') + ' #' + next.id,
    fails: f.count,
    reason: String(reason || '').slice(0, 120),
  });
  return true;
}
function noteGroupSuccess(ch) {
  if (!ch) return;
  groupFail.delete(ch.id);
  // 真播成功了：清掉该组的切换计数与静音（说明当前源是好的）
  const g = groupOf(ch);
  if (g) { groupHops.delete(g.key); groupMute.delete(g.key); }
}
// 该频道是否应被重定向到同组更优的源（目标必须健康，避免来回弹）
function groupRedirectTarget(ch) {
  if (!ch || !GROUP_PREF.enabled || !GROUP_PREF.autoFailover) return null;
  const g = groupOf(ch);
  if (!isMultiGroup(g)) return null;
  if (GROUP_PREF.pin[g.key]) return null;
  const cur = groupCurrent(g);
  if (!cur || cur.id === ch.id) return null;
  const q = CHANNEL_CHECK.quality.get(cur.id);
  if (q && q.state === 'bad') return null;
  const f = groupFail.get(cur.id);
  if (f && f.count >= GROUP_THRESHOLD && Date.now() - f.at < GROUP_FAIL_WINDOW) return null;
  return cur;
}
function redirectToGroupPeer(req, res, ch, line) {
  if (!req || !req._xtePlayEntry) return false;
  if (res.headersSent) return false;
  const tgt = groupRedirectTarget(ch);
  if (!tgt) return false;
  const loc = withPlayKey('/play/' + encodeURIComponent(tgt.id) + '.m3u8?gsw=1' + (line ? '&line=' + encodeURIComponent(line) : ''));
  log('info', '多源优选切换播放地址', { from: ch.id, to: tgt.id, name: tgt.name || '' });
  res.writeHead(302, { Location: loc, 'Cache-Control': 'no-cache, no-store', 'Access-Control-Allow-Origin': '*' });
  res.end();
  return true;
}
// 质量检测跑完后按最新结果重选各组最优源
function autoPickGroups() {
  if (!GROUP_PREF.enabled || !GROUP_PREF.dedupe) return 0;
  let changed = 0;
  for (const g of channelGroupMap().values()) {
    if (!isMultiGroup(g)) continue;
    if (GROUP_PREF.pin[g.key]) continue;
    const best = sortGroupMembers(g)[0];
    if (!best) continue;
    const rt = GROUP_RUNTIME.get(g.key);
    if (!rt || rt.currentId !== best.id) {
      GROUP_RUNTIME.set(g.key, { currentId: best.id, switchedAt: Date.now(), from: (rt && rt.currentId) || '', reason: 'quality' });
      GROUP_PREF.lastGood[g.key] = best.id;
      changed++;
    }
  }
  if (changed) { persistGroups(); log('info', '多源优选按最新质量重选完成', { groups: changed }); }
  return changed;
}

// 给前端的多源组快照
function groupsSnapshot() {
  const map = channelGroupMap();
  const multi = [];
  for (const g of map.values()) {
    if (!isMultiGroup(g)) continue;
    const cur = groupCurrent(g);
    const rt = GROUP_RUNTIME.get(g.key) || {};
    const members = g.members.map((c) => {
      const q = CHANNEL_CHECK.quality.get(c.id);
      const src = sources.find((s) => s.id === c.sourceId);
      const f = groupFail.get(c.id);
      return {
        id: c.id,
        name: c.name || c.url,
        url: c.url,
        state: q ? q.state : 'unknown',
        reason: q ? (q.reason || '') : '未检测',
        kbps: (q && q.kbps) || 0,
        ms: (q && q.ms) || 0,
        source: src ? src.name : '',
        enabled: c.enabled !== false,
        current: !!cur && cur.id === c.id,
        pinned: GROUP_PREF.pin[g.key] === c.id,
        fails: (f && f.count) || 0,
      };
    }).sort((a, b) => (b.current - a.current) || (b.kbps - a.kbps));
    multi.push({
      key: g.key,
      name: g.name,
      count: g.members.length,
      currentId: cur ? cur.id : '',
      current: cur ? (cur.name || cur.url) : '',
      switchedAt: rt.switchedAt || 0,
      reason: rt.reason || '',
      pinned: !!GROUP_PREF.pin[g.key],
      members,
    });
  }
  multi.sort((a, b) => (b.count - a.count) || String(a.name).localeCompare(String(b.name), 'zh'));
  return Object.assign(groupsSummary(), { count: multi.length, groups: multi });
}

function channelCheckStatus() {
  const st = {
    running: CHANNEL_CHECK.running,
    total: CHANNEL_CHECK.total,
    done: CHANNEL_CHECK.done,
    ok: CHANNEL_CHECK.ok,                 // 优秀
    fairCount: CHANNEL_CHECK.fair,
    badCount: CHANNEL_CHECK.bad.length,
    badIds: CHANNEL_CHECK.bad.map((b) => b.id),
    badSample: CHANNEL_CHECK.bad.slice(0, 20),
    startedAt: CHANNEL_CHECK.startedAt,
    finishedAt: CHANNEL_CHECK.finishedAt,
    disableBad: CHANNEL_CHECK.disableBad,
    qualityAt: CHANNEL_CHECK.qualityAt,
    sourceStats: qualityBySource(),
  };
  // 检测中不返回全量结果（每 1.5s 轮询）；结束后前端一次取回做徽标
  if (!CHANNEL_CHECK.running) st.results = Object.fromEntries(CHANNEL_CHECK.quality);
  return st;
}

// 把底层网络错误翻译成用户能看懂的原因（写进 badSample，前端悬浮显示）
function probeFailReason(e) {
  const code = (e && e.code) || '';
  const msg = (e && e.message) || String(e || '');
  if (code === 'ECONNRESET') return '源站重置连接';
  if (code === 'ETIMEDOUT' || /timed? ?out|timeout/i.test(msg)) return '访问超时（8s）';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '域名解析失败';
  if (code === 'ECONNREFUSED') return '源站拒绝连接';
  if (/aborted|socket hang up/i.test(msg)) return '连接被中止';
  return '探测失败：' + msg.slice(0, 80);
}

async function probeChannel(ch) {
  const t0 = Date.now();
  const UA = { 'User-Agent': 'Mozilla/5.0 (XTE-IPTV/5.2.4; +quality-check)' };
  const out = { state: 'bad', reason: '', ms: 0, segMs: 0, bytes: 0, kbps: 0, kind: 'hls' };
  const fail = (reason) => { out.state = 'bad'; out.reason = reason; out.ms = Date.now() - t0; return out; };
  const headerInt = (headers, name) => {
    try { return parseInt(String((headers && headers[name]) || '0').split('/').pop(), 10) || 0; } catch { return 0; }
  };
  try {
    if (isProgressiveMedia(ch.url)) {
      out.kind = 'progressive';
      const r = await fetchUpstream(ch.url, { headers: Object.assign({ Range: 'bytes=0-1023' }, UA), timeoutMs: 8000 });
      const st = r.status;
      const total = headerInt(r.res.headers, 'content-range') || headerInt(r.res.headers, 'content-length');
      try { r.res.destroy(); } catch {}
      out.ms = Date.now() - t0;
      out.bytes = total;
      if (st >= 400) return fail('首字节 HTTP ' + st);
      if (out.ms > 4000) { out.state = 'fair'; out.reason = '响应偏慢 ' + (out.ms / 1000).toFixed(1) + 's'; return out; }
      out.state = 'good';
      return out;
    }
    const buf = await fetchText(ch.url, UA, 8000);
    const text = buf.toString('utf8');
    if (!isHlsPlaylistText(text)) {
      const head = text.slice(0, 400);
      if (/^\s*</.test(head) || /(登录|订阅|过期|失效|无效|forbidden|unauthorized|not found|error)/i.test(head)) {
        return fail('上游返回网页而不是播放列表（可能需登录或已下线）');
      }
      return fail('不是有效的 HLS 播放列表');
    }
    // v5.2.4：主清单（#EXT-X-STREAM-INF）本身不含分片，必须跟进子清单才算真测过。
    // 否则「主清单能打开、子清单全挂」的源会被误判为优秀，多源优选就总挑到它。
    let plText = text;
    let plUrl = ch.url;
    for (let hop = 0; hop < 2; hop++) {
      if (!/#EXT-X-STREAM-INF/i.test(plText)) break;
      const variant = firstVariantUri(plText, plUrl);
      if (!variant || variant === plUrl) { plText = ''; break; }
      const vb = await fetchText(variant, UA, 8000);
      plText = vb.toString('utf8');
      plUrl = variant;
    }
    if (!plText) return fail('主清单没有可用的子清单（子地址缺失或指向自身）');
    if (!isHlsPlaylistText(plText)) return fail('子播放列表无效（可能需登录或已下线）');
    const plMs = Date.now() - t0;
    const pl = parseMediaPlaylist(plText, plUrl);
    const seg = pl.segs[0];
    if (!seg) {
      out.ms = plMs;
      out.state = 'fair';
      out.reason = '播放列表暂无可播分片（直播窗口为空）';
      return out;
    }
    const mDur = plText.match(/#EXTINF:\s*([\d.]+)/);
    const dur = mDur ? Number(mDur[1]) : 0;
    const t1 = Date.now();
    const r2 = await fetchUpstream(seg, { headers: Object.assign({ Range: 'bytes=0-2047' }, UA), timeoutMs: 8000 });
    const st2 = r2.status;
    const total = headerInt(r2.res.headers, 'content-range') || headerInt(r2.res.headers, 'content-length');
    try { r2.res.destroy(); } catch {}
    out.ms = Date.now() - t0;
    out.segMs = Date.now() - t1;
    out.bytes = total;
    if (st2 >= 400) return fail('首个分片 HTTP ' + st2);
    if (dur > 0 && total > 0) out.kbps = Math.round((total * 8) / dur / 1000);
    if (total > 0 && total < 20000) {
      out.state = 'fair';
      out.reason = '分片仅 ' + Math.max(1, Math.round(total / 1024)) + 'KB，可能是不稳定源';
      return out;
    }
    if (out.ms > 3000 || out.segMs > 2000) {
      out.state = 'fair';
      out.reason = '响应偏慢（列表 ' + plMs + 'ms / 首片 ' + out.segMs + 'ms）';
      return out;
    }
    out.state = 'good';
    return out;
  } catch (e) {
    return fail(probeFailReason(e));
  }
}

function startChannelCheck(targets, disableBad) {
  CHANNEL_CHECK.running = true;
  CHANNEL_CHECK.total = targets.length;
  CHANNEL_CHECK.done = 0;
  CHANNEL_CHECK.ok = 0;
  CHANNEL_CHECK.fair = 0;
  CHANNEL_CHECK.bad = [];
  CHANNEL_CHECK.startedAt = Date.now();
  CHANNEL_CHECK.finishedAt = 0;
  CHANNEL_CHECK.disableBad = !!disableBad;
  CHANNEL_CHECK.aborted = false;
  CHANNEL_CHECK.quality.clear();
  const queue = targets.slice();
  log('info', '开始频道质量检测', { total: queue.length, disableBad: !!disableBad, concurrency: CHANNEL_CHECK.concurrency });

  const worker = async () => {
    while (queue.length && !CHANNEL_CHECK.aborted) {
      const ch = queue.shift();
      let r;
      const t0 = Date.now();
      try {
        // 单个频道最多 20s：探测内部已有 8s 空闲超时 + 16s 读体超时，这里再兜一层总时限，
        // 防止个别源站「连上就不吐数据/永久 trickle」把 8 个并发槽位全部占死（批量检测会整批卡住）。
        r = await Promise.race([
          probeChannel(ch),
          new Promise((_, rej) => setTimeout(() => rej(new Error('探测总耗时超过 20s')), 20000).unref()),
        ]);
      } catch (e) {
        r = { state: 'bad', reason: (e && e.message) || '探测异常', ms: Date.now() - t0 };
      }
      if (CHANNEL_CHECK.aborted) break;
      r.at = Date.now();
      CHANNEL_CHECK.done++;
      CHANNEL_CHECK.quality.set(ch.id, r);
      if (r.state === 'good') CHANNEL_CHECK.ok++;
      else if (r.state === 'fair') CHANNEL_CHECK.fair++;
      else CHANNEL_CHECK.bad.push({ id: ch.id, name: ch.name || ch.url, reason: r.reason || '不可用', ms: r.ms || 0 });
    }
  };
  const n = Math.max(1, Math.min(CHANNEL_CHECK.concurrency, queue.length));
  Promise.all(Array.from({ length: n }, () => worker())).then(() => {
    CHANNEL_CHECK.running = false;
    CHANNEL_CHECK.finishedAt = Date.now();
    persistCheckResult();
    autoPickGroups();   // v5.2.4：检测完按最新质量重选各组最优源
    let disabled = 0;
    if (CHANNEL_CHECK.disableBad && CHANNEL_CHECK.bad.length) {
      const badIds = new Set(CHANNEL_CHECK.bad.map((b) => b.id));
      for (const c of channels) {
        if (badIds.has(c.id) && c.enabled !== false) { c.enabled = false; disabled++; }
      }
      if (disabled) persistChannels();
    }
    log('info', '频道质量检测完成', {
      total: CHANNEL_CHECK.total, good: CHANNEL_CHECK.ok, fair: CHANNEL_CHECK.fair,
      bad: CHANNEL_CHECK.bad.length, disabled,
      costMs: CHANNEL_CHECK.finishedAt - CHANNEL_CHECK.startedAt,
    });
  }).catch((e) => {
    CHANNEL_CHECK.running = false;
    CHANNEL_CHECK.finishedAt = Date.now();
    log('error', '频道质量检测异常', { error: e.message });
  });
  return queue.length;
}

async function handleApi(req, res, parsed) {
  const p = parsed.pathname;
  const method = req.method;

  // 登录：校验用户名密码，返回会话 token
  if (p === '/api/auth/login' && method === 'POST') {
    const body = JSON.parse(await readBody(req));
    if (setupRequired()) {
      return sendJson(res, 409, { ok: false, setupRequired: true, error: '首次使用请先设置管理员账号' });
    }
    const ip = clientIp(req);
    if (loginBlocked(ip)) {
      log('warn', '登录失败次数过多，已暂时拒绝', { ip });
      return sendJson(res, 429, { ok: false, error: '尝试次数过多，请 1 分钟后再试' });
    }
    // 未启用认证时直接放行
    if (!config.authEnabled) return sendJson(res, 200, { ok: true, token: createSession(), authEnabled: false });
    const user = String(body.username || '');
    const pass = String(body.password || '');
    if (user === config.authUser && hashPass(user, pass) === config.authPassHash) {
      const token = createSession();
      LOGIN_FAILS.delete(ip);
      setAuthCookie(res, token);
      log('info', '管理后台登录成功', { user, ip });
      return sendJson(res, 200, { ok: true, token, authEnabled: true, username: user });
    }
    noteLoginFail(ip);
    log('warn', '管理后台登录失败', { user, ip });
    return sendJson(res, 401, { ok: false, error: '用户名或密码错误' });
  }

  // 登出
  if (p === '/api/auth/logout' && method === 'POST') {
    const t = getRequestToken(req, parsed);
    if (t) AUTH_SESSIONS.delete(t);
    setAuthCookie(res, '');
    return sendJson(res, 200, { ok: true });
  }

  // 当前认证状态（前端用来决定是否显示登录页）
  if (p === '/api/auth/status' && method === 'GET') {
    // 令牌只发给已登录的浏览器；匿名请求只回 mode（商店审核要求：免鉴权接口不得泄露播放凭证）
    const authed = isAuthenticated(req, parsed);
    return sendJson(res, 200, {
      authEnabled: !!config.authEnabled,
      authenticated: authed,
      setupRequired: setupRequired(),
      username: authed ? (config.authUser || '') : '',
      playAuth: { mode: playAuthRequired() ? 'token' : 'off', token: authed ? (config.playToken || '') : '' },
    });
  }

  // 设置/修改用户名密码（需已登录，或未启用认证时用于首次设置）
  if (p === '/api/auth/setup' && method === 'POST') {
    const firstTime = setupRequired();
    if (!firstTime && !isAuthenticated(req, parsed)) {
      return sendJson(res, 401, { ok: false, error: '请先登录' });
    }
    const body = JSON.parse(await readBody(req));
    // 已有密码时必须提供旧密码
    if (!firstTime) {
      if (hashPass(config.authUser, String(body.oldPassword || '')) !== config.authPassHash) {
        return sendJson(res, 403, { ok: false, error: '当前密码不正确' });
      }
    }
    const user = String(body.username || '').trim();
    const pass = String(body.password || '');
    if (!user || !pass) return sendJson(res, 400, { ok: false, error: '用户名和密码不能为空' });
    if (pass.length < 6) return sendJson(res, 400, { ok: false, error: '密码至少 6 位' });
    config.authUser = user;
    config.authPassHash = hashPass(user, pass);
    config.authEnabled = true;
    persistConfig();
    const token = createSession();
    setAuthCookie(res, token);
    log('info', '管理认证已设置', { user });
    return sendJson(res, 200, { ok: true, token, authEnabled: true, username: user });
  }

  // 播放地址鉴权：开启 / 关闭 / 重置令牌（需已登录）
  if (p === '/api/auth/play' && method === 'POST') {
    if (!isAuthenticated(req, parsed)) return sendJson(res, 401, { ok: false, error: '请先登录' });
    const body = JSON.parse(await readBody(req));
    const act = String(body.action || '');
    if (act === 'on') config.playAuth = 'token';
    else if (act === 'off') config.playAuth = 'off';
    else if (act === 'regen') config.playToken = crypto.randomBytes(12).toString('hex');
    else return sendJson(res, 400, { ok: false, error: '未知操作' });
    persistConfig();
    log('info', '播放地址鉴权已更新', { mode: config.playAuth, action: act });
    return sendJson(res, 200, {
      ok: true, playAuth: { mode: playAuthRequired() ? 'token' : 'off', token: config.playToken },
    });
  }

  // 关闭认证（需已登录）
  if (p === '/api/auth/disable' && method === 'POST') {
    if (!isAuthenticated(req, parsed)) return sendJson(res, 401, { ok: false, error: '请先登录' });
    config.authEnabled = false;
    config.authUser = '';
    config.authPassHash = '';
    persistConfig();
    setAuthCookie(res, '');
    log('info', '管理认证已关闭', {});
    return sendJson(res, 200, { ok: true });
  }

  // 概览仪表盘
  if (p === '/api/status' && method === 'GET') {
    return sendJson(res, 200, {
      version: APP_VERSION,
      mode: 'smart',
      port: PORT,
      defaultPort: ENV_PORT,
      authEnabled: !!config.authEnabled,
      playAuth: { mode: playAuthRequired() ? 'token' : 'off', token: config.playToken || '' },
      channelCount: channels.length,
      sourceCount: sources.length,
      sessionCount: sessions.size,
      uptimeSec: Math.round(process.uptime()),
      memMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      mem: memSnapshot(),
      downloads: {
        active: DOWNLOAD_SCHED.activeCount(),
        queued: DOWNLOAD_SCHED.queued(),
        maxConcurrent: DOWNLOAD_SCHED.maxConcurrent,
        globalKbps: DOWNLOAD_SCHED.kbps(),
      },
      groups: groupsSummary(),
    });
  }

  // 多源优选：GET 看所有「同名多源」组与当前选中的源
  if (p === '/api/groups' && method === 'GET') {
    return sendJson(res, 200, groupsSnapshot());
  }
  // 多源优选：POST 开关 / 锁定某个源 / 解除锁定 / 重新挑选
  if (p === '/api/groups' && method === 'POST') {
    const body = JSON.parse(await readBody(req));
    const map = channelGroupMap();
    let touched = 0;
    if (body.enabled !== undefined) GROUP_PREF.enabled = !!body.enabled;
    if (body.dedupe !== undefined) GROUP_PREF.dedupe = !!body.dedupe;
    if (body.autoFailover !== undefined) GROUP_PREF.autoFailover = !!body.autoFailover;
    if (body.pin && body.pin.key) {
      const key = String(body.pin.key);
      const id = String(body.pin.id || '');
      const g = map.get(key);
      if (!g) return sendJson(res, 404, { error: '分组不存在' });
      if (id) {
        if (!g.members.some((c) => c.id === id)) return sendJson(res, 400, { error: '该频道不在此分组内' });
        GROUP_PREF.pin[key] = id;
        GROUP_RUNTIME.delete(key);
        log('info', '多源优选已锁定源', { group: g.name, channelId: id });
      } else {
        delete GROUP_PREF.pin[key];
        log('info', '多源优选已取消锁定', { group: g.name });
      }
      touched++;
    }
    if (body.unpin && body.unpin.key) {
      delete GROUP_PREF.pin[String(body.unpin.key)];
      GROUP_RUNTIME.delete(String(body.unpin.key));
      touched++;
    }
    if (body.repick && body.repick.key) {
      const key = String(body.repick.key);
      const g = map.get(key);
      if (!g) return sendJson(res, 404, { error: '分组不存在' });
      delete GROUP_PREF.pin[key];
      GROUP_RUNTIME.delete(key);
      const best = sortGroupMembers(g)[0];
      if (best) { GROUP_RUNTIME.set(key, { currentId: best.id, switchedAt: Date.now(), reason: 'manual-repick' }); GROUP_PREF.lastGood[key] = best.id; }
      touched++;
    }
    if (body.repickAll) {
      for (const key of Object.keys(GROUP_PREF.pin)) delete GROUP_PREF.pin[key];
      GROUP_RUNTIME.clear();
      touched += autoPickGroups();
    }
    persistGroups();
    return sendJson(res, 200, Object.assign({ ok: true, touched }, groupsSummary()));
  }

  // 会话列表
  if (p === '/api/sessions' && method === 'GET') {
    const now = Date.now();
    const list = [...sessions.values()].map((s) => ({
      id: s.id,
      channel: s.chan.name || '',
      logo: logoForChannel(s.chan),
      group: s.chan.group || '',
      mode: 'smart',
      active: s.active,
      state: s.playState(),
      idleSec: Math.round((now - s.lastClientAt) / 1000),
      sinceClientSec: Math.round((now - s.lastClientAt) / 1000),
      cached: s.segs.size,
      cacheMB: Math.round((s.cacheBytes || 0) / 1024 / 1024),
      bad: s.badKeys.size,
      hit: s.stats.hit,
      miss: s.stats.miss,
      prefetched: s.stats.prefetched,
      fail: s.stats.fail,
      seq: s.mediaSeq,
      lastError: s.lastErrAt ? { msg: s.lastErrMsg, ageSec: Math.round((now - s.lastErrAt) / 1000) } : null,
      clientIp: s.clientIp,
      clientLocation: ipLocation(s.clientIp),
      terminal: s.terminal,
      line: s.line,
      ua: s.userAgent,
    }));
    // 只把「仍有活跃连接」或「最近有观众活动(活动窗口内)」的会话展示在连接明细里。
    // 切台后无观众的会话最多再显示 activeWindowMs 秒即消失，不再堆积多个旧频道。
    const winSec = Math.round((config.activeWindowMs || 20000) / 1000);
    const visible = list.filter((x) => x.active > 0 || x.sinceClientSec <= winSec);
    return sendJson(res, 200, visible);
  }

  // 多线路播放地址（管理页卡片使用）
  if (p === '/api/playurls' && method === 'GET') {
    const bases = getLineBases();
    const enabled = channels.filter((c) => c.enabled !== false).length;
    return sendJson(res, 200, {
      inner: bases.inner ? { enabled: true, url: bases.inner + '/m3u/inner.m3u8' } : { enabled: false, url: '' },
      ipv6: bases.ipv6 ? { enabled: true, url: bases.ipv6 + '/m3u/ipv6.m3u8' } : { enabled: false, url: '' },
      frp: bases.frp ? { enabled: true, url: bases.frp + '/m3u/frp.m3u8' } : { enabled: false, url: '' },
      all: config.mergeLines ? { enabled: true, url: (bases.inner || bases.ipv6 || bases.frp || '') + '/m3u/all.m3u8' } : { enabled: false, url: '' },
      channelCount: enabled,
    });
  }

  // 配置
  if (p === '/api/config' && method === 'GET') return sendJson(res, 200, config);
  if (p === '/api/config' && method === 'POST') {
    const body = JSON.parse(await readBody(req));
    const allowed = ['cacheWindow', 'prefetchAhead', 'sessionTtlMs',
      'segmentTtlMs', 'segRetry', 'segRetryIntervalMs',
      'refreshIntervalMin', 'logBufferSize'];
    for (const k of allowed) {
      if (body[k] !== undefined) config[k] = body[k];
    }
    // 码率上限（v5.2.9）：0=不限，其余 500~50000 kbps
    if (body.maxBitrateKbps !== undefined) {
      const mb = parseInt(body.maxBitrateKbps, 10);
      if (!Number.isInteger(mb) || mb < 0 || (mb > 0 && mb < 500) || mb > 50000) {
        return sendJson(res, 400, { error: '码率上限需为 0（不限）或 500~50000 kbps' });
      }
      config.maxBitrateKbps = mb;
      // 上限变了就按新上限重选各组当前源（否则要等下次检测才生效）
      try { autoPickGroups(); } catch (e) {}
    }
    if (body.lineInner) config.lineInner = normalizeLine(body.lineInner, { allowEmptyHost: true });
    if (body.lineIpv6) config.lineIpv6 = normalizeLine(body.lineIpv6);
    if (body.lineFrp) config.lineFrp = normalizeLine(body.lineFrp, { optionalPort: true });
    if (body.mergeLines !== undefined) config.mergeLines = body.mergeLines === true;
    // 自定义服务端口（v5.2.7）：保存后热切换监听，无需重装/重启应用
    let portChange = null;
    if (body.port !== undefined && body.port !== '' && body.port !== null) {
      const np = parseInt(body.port, 10);
      if (!Number.isInteger(np) || np < 1024 || np > 65535) {
        return sendJson(res, 400, { error: '端口需在 1024~65535 之间（1024 以下需要 root 权限）' });
      }
      if (np !== PORT) portChange = np;
    }
    if (portChange) config.port = portChange;
    persistConfig();
    scheduleAutoRefresh();
    log('info', '配置更新', { mergeLines: config.mergeLines, port: PORT });
    if (portChange) {
      // 先回响应，再切端口（避免把当前这次请求掐断）
      sendJson(res, 200, Object.assign({}, config, { port: portChange, portChanging: true }));
      setTimeout(() => switchPort(portChange), 300);
      return;
    }
    return sendJson(res, 200, config);
  }

  // 源 CRUD
  if (p === '/api/sources' && method === 'GET') {
    // v5.2.3：附带最近一次质量检测的按源汇总（源管理页显示可用率）
    const qs = new Map(qualityBySource().map((q) => [q.sourceId, q]));
    return sendJson(res, 200, sources.map((s) => Object.assign({}, s, { quality: qs.get(s.id) || null })));
  }
  if (p === '/api/sources' && method === 'POST') {
    const body = JSON.parse(await readBody(req));
    if (!body.name) return sendJson(res, 400, { error: 'name required' });
    // 三种来源：remote(远程URL) / local(服务器本地路径) / text(粘贴或上传的 M3U 文本)
    const origin = ['url', 'upload', 'text'].includes(body.origin) ? body.origin : 'url';
    let srcType = body.type === 'local' ? 'local' : 'remote';
    let srcUrl = (body.url || '').trim();
    let content = '';
    if (origin === 'upload' || origin === 'text') {
      content = (body.content || '').toString();
      if (!content || !/^#EXTM3U/i.test(content.trim())) {
        return sendJson(res, 400, { error: 'M3U 内容无效（需以 #EXTM3U 开头）' });
      }
      srcType = 'local'; // 落盘后按本地文件读取，刷新无需重新上传
    } else if (!srcUrl) {
      return sendJson(res, 400, { error: 'url required' });
    }
    if (origin === 'url' && /^https?:\/\//i.test(srcUrl)) {
      srcType = 'remote';
    } else if (origin === 'url' && srcType === 'local') {
      const chk = localPathAllowed(srcUrl);
      if (!chk.ok) return sendJson(res, 400, { error: '本地源路径不被允许：' + chk.reason });
      srcUrl = chk.path;
    }
    const id = crypto.createHash('sha1')
      .update((srcUrl || content) + Date.now()).digest('hex').slice(0, 12);
    if (origin === 'upload' || origin === 'text') {
      const uploadDir = path.join(DATA_DIR, 'sources');
      fs.mkdirSync(uploadDir, { recursive: true });
      srcUrl = path.join(uploadDir, 'src_' + id + '.m3u');
      fs.writeFileSync(srcUrl, content, 'utf8');
    }
    const src = {
      id,
      name: body.name,
      url: srcUrl,
      type: srcType,
      origin,
      enabled: body.enabled !== false,
      autoRefresh: origin === 'url' ? body.autoRefresh !== false : false,
      createdAt: Date.now(),
      lastRefreshAt: 0,
      channelCount: 0,
      error: '',
    };
    sources.push(src);
    persistSources();
    try {
      await refreshSource(src);
    } catch {}
    return sendJson(res, 200, src);
  }
  if (p === '/api/sources/refresh' && method === 'POST') {
    const body = await readBody(req)
      .then((t) => { try { return JSON.parse(t || '{}'); } catch { return {}; } })
      .catch(() => ({}));
    if (body.id) {
      const src = sources.find((s) => s.id === body.id);
      if (!src) return sendJson(res, 404, { error: 'source not found' });
      try { await refreshSource(src); return sendJson(res, 200, src); }
      catch (e) { return sendJson(res, 502, { error: e.message }); }
    }
    await refreshAllSources();
    return sendJson(res, 200, { ok: true });
  }
  let sm = p.match(/^\/api\/sources\/([^/]+)$/);
  if (sm && method === 'DELETE') {
    const id = sm[1];
    const src = sources.find((s) => s.id === id);
    channels = channels.filter((c) => c.sourceId !== id);
    sources = sources.filter((s) => s.id !== id);
    // 该源已删，针对它的屏蔽记录也一并清掉（避免 blocked.json 越积越多）
    const beforeBlocked = blockedChannels.length;
    blockedChannels = blockedChannels.filter((b) => b.sourceId !== id);
    if (blockedChannels.length !== beforeBlocked) persistBlocked();
    persistSources(); persistChannels();
    // 删除上传/粘贴落盘的 m3u 备份文件
    if (src && (src.origin === 'upload' || src.origin === 'text')) {
      try { if (src.url && fs.existsSync(src.url)) fs.unlinkSync(src.url); } catch {}
    }
    return sendJson(res, 200, { ok: true });
  }
  if (sm && method === 'PATCH') {
    const id = sm[1];
    const src = sources.find((s) => s.id === id);
    if (!src) return sendJson(res, 404, { error: 'not found' });
    const body = JSON.parse(await readBody(req));
    // v5.2.12：改地址/类型也必须过白名单，否则 PATCH 可以绕过 POST 的限制读到任意文件
    if (body.url !== undefined || body.type !== undefined) {
      const nextUrl = body.url !== undefined ? String(body.url).trim() : String(src.url || '');
      const nextType = body.type !== undefined ? (body.type === 'local' ? 'local' : 'remote') : src.type;
      if (nextType === 'local' && !/^https?:\/\//i.test(nextUrl)) {
        const chk = localPathAllowed(nextUrl);
        if (!chk.ok) return sendJson(res, 400, { error: '本地源路径不被允许：' + chk.reason });
        body.url = chk.path;
      }
    }
    for (const k of ['name', 'url', 'enabled', 'autoRefresh', 'type']) {
      if (body[k] !== undefined) src[k] = body[k];
    }
    persistSources();
    return sendJson(res, 200, src);
  }

  // 频道
  if (p === '/api/channels' && method === 'GET') {
    const page = parseInt(parsed.query.page || '1', 10);
    const size = parseInt(parsed.query.size || '2000', 10);
    const q = (parsed.query.q || '').toLowerCase();
    let list = channels;
    if (q) list = list.filter((c) =>
      (c.name || '').toLowerCase().includes(q) ||
      (c.group || '').toLowerCase().includes(q));
    const total = list.length;
    const start = (page - 1) * size;
    return sendJson(res, 200, { total, page, size, items: list.slice(start, start + size) });
  }
  // 频道可用性检测：POST 启动（all/ids/q + disableBad），GET 查进度
  if (p === '/api/channels/check' && method === 'GET') {
    return sendJson(res, 200, channelCheckStatus());
  }
  if (p === '/api/channels/check' && method === 'POST') {
    if (CHANNEL_CHECK.running) return sendJson(res, 409, { error: '检测正在进行中', status: channelCheckStatus() });
    const body = JSON.parse(await readBody(req));
    let targets = channels.filter((c) => c.enabled !== false);
    // v5.2.3：可只检测某一条源（源管理页的「检测该源」）
    if (body.sourceId) targets = targets.filter((c) => c.sourceId === body.sourceId);
    if (!body.all) {
      const idSet = new Set(Array.isArray(body.ids) ? body.ids : []);
      if (idSet.size) targets = targets.filter((c) => idSet.has(c.id));
    }
    if (body.q) {
      const q = String(body.q).toLowerCase();
      targets = targets.filter((c) => (c.name || '').toLowerCase().includes(q) || (c.group || '').toLowerCase().includes(q));
    }
    if (!targets.length) return sendJson(res, 400, { error: '没有可检测的启用频道' });
    if (targets.length > 4000) targets = targets.slice(0, 4000);
    startChannelCheck(targets, body.disableBad === true);
    return sendJson(res, 200, { started: true, total: targets.length, status: channelCheckStatus() });
  }

  // 批量操作：{ ids?: string[], all?: boolean, q?: string, action: 'enable'|'disable'|'delete'|'group', group?: string }
  if (p === '/api/channels/batch' && method === 'POST') {
    const body = JSON.parse(await readBody(req));
    let targets = channels;
    if (!body.all) {
      const idSet = new Set(Array.isArray(body.ids) ? body.ids : []);
      targets = channels.filter((c) => idSet.has(c.id));
    } else if (body.q) {
      const q = String(body.q).toLowerCase();
      targets = channels.filter((c) =>
        (c.name || '').toLowerCase().includes(q) ||
        (c.group || '').toLowerCase().includes(q));
    }
    const count = targets.length;
    if (body.action === 'enable') {
      targets.forEach((c) => { c.enabled = true; });
    } else if (body.action === 'disable') {
      targets.forEach((c) => { c.enabled = false; });
    } else if (body.action === 'group') {
      const g = typeof body.group === 'string' ? body.group.trim() : '';
      targets.forEach((c) => { c.group = g; });
    } else if (body.action === 'delete') {
      const delIds = new Set(targets.map((c) => c.id));
      // v5.2.3：删除前记进屏蔽名单，否则下次源刷新（默认 30 分钟一次）又会长回来
      if (body.remember !== false) addBlockedChannels(targets);
      for (let i = channels.length - 1; i >= 0; i--) {
        if (delIds.has(channels[i].id)) channels.splice(i, 1);
      }
      for (const id of delIds) CHANNEL_CHECK.quality.delete(id);
      invalidateGroups();
      if (!CHANNEL_CHECK.running) { recountQuality(); persistCheckResult(); }
    } else {
      return sendJson(res, 400, { error: 'unknown action' });
    }
    persistChannels();
    log('info', `频道批量操作 action=${body.action} affected=${count} all=${!!body.all}`);
    return sendJson(res, 200, { affected: count, total: channels.length });
  }

  // v5.2.3 已删除频道的屏蔽名单（源刷新不会把这些地址刷回来）
  //   GET  → { count, items:[{url,name,sourceId,at}] }
  //   POST {action:'clear'}              解除全部屏蔽，并重新解析受影响的源
  //        {action:'restore', urls:[…]}  解除指定地址
  if (p === '/api/channels/blocked' && method === 'GET') {
    return sendJson(res, 200, { count: blockedChannels.length, items: blockedChannels.slice(-200).reverse() });
  }
  if (p === '/api/channels/blocked' && method === 'POST') {
    const body = await readBody(req)
      .then((t) => { try { return JSON.parse(t || '{}'); } catch { return {}; } })
      .catch(() => ({}));
    const onlyUrls = Array.isArray(body.urls) ? new Set(body.urls) : null;
    const before = blockedChannels.length;
    const affected = new Set();
    const keep = [];
    for (const b of blockedChannels) {
      const hit = onlyUrls ? onlyUrls.has(b.url) : true;
      if (hit) { if (b.sourceId) affected.add(b.sourceId); }
      else keep.push(b);
    }
    blockedChannels = keep;
    persistBlocked();
    // 解除屏蔽后立刻重新解析对应的源，把频道长回来
    const chBefore = channels.length;
    for (const sid of affected) {
      const src = sources.find((x) => x.id === sid);
      if (!src) continue;
      try { await refreshSource(src); } catch {}
    }
    const restored = Math.max(0, channels.length - chBefore);
    const removed = before - keep.length;
    log('info', '解除频道屏蔽', { removed, remainder: blockedChannels.length, restored });
    return sendJson(res, 200, { removed, count: blockedChannels.length, restored });
  }

  // 频道导出：GET /api/channels/export
  //   scope=all(默认全部) | selected(按 ids，逗号分隔) | search(按 q)
  //   includeDisabled=1 时包含已禁用频道
  //   line=inner(默认)|ipv6|frp|all  决定分片走哪条线路的 XTE 代理地址（播放器可直接播放）
  //   raw=1 时导出频道原始流地址（备份/迁移用，不经过 XTE）
  if (p === '/api/channels/export' && method === 'GET') {
    const scope = parsed.query.scope || 'all';
    const includeDisabled = parsed.query.includeDisabled === '1';
    const line = ['inner', 'ipv6', 'frp', 'all'].includes(parsed.query.line) ? parsed.query.line : 'inner';
    const raw = parsed.query.raw === '1';
    let list = channels.slice();
    if (scope === 'selected' && parsed.query.ids) {
      const idSet = new Set(String(parsed.query.ids).split(',').map(s => s.trim()).filter(Boolean));
      list = list.filter(c => idSet.has(c.id));
    } else if (scope === 'search' && parsed.query.q) {
      const q = String(parsed.query.q).toLowerCase();
      list = list.filter(c =>
        (c.name || '').toLowerCase().includes(q) ||
        (c.group || '').toLowerCase().includes(q));
    }
    if (!includeDisabled) list = list.filter(c => c.enabled !== false);

    const lines = ['#EXTM3U', '#PLAYLIST:XTE-IPTV 频道导出 (' + list.length + ')'];
    const labels = { inner: '内网', ipv6: 'IPv6', frp: 'FRP' };
    // raw 模式不需要基地址；代理模式用请求 Host 作为播放基地址（与实际可达性一致）
    const base = raw ? '' : resolvePlaybackBase(line, req);
    for (const ch of list) {
      const name = ch.name || ch.url || '频道';
      if (raw) {
        // 原始流地址：直接导出频道的真实 m3u8 地址
        lines.push(buildChannelExtinf(ch));
        lines.push(ch.url || '');
      } else if (line === 'all') {
        for (const kind of ['inner', 'ipv6', 'frp']) {
          const b = resolvePlaybackBase(kind, req); if (!b) continue;
          const meta = ['-1'];
          if (ch.group) meta.push('group-title="' + ch.group.replace(/"/g, '') + '"');
          if (ch.tvgId) meta.push('tvg-id="' + ch.tvgId.replace(/"/g, '') + '"');
          if (ch.logo) meta.push('tvg-logo="' + ch.logo.replace(/"/g, '') + '"');
          meta.push('tvg-name="' + name.replace(/"/g, '') + ' [' + labels[kind] + ']"');
          lines.push('#EXTINF:' + meta.join(' ') + ',' + name + ' [' + labels[kind] + ']');
          lines.push(channelPlayUrl(b, ch, kind));
        }
      } else {
        lines.push(buildChannelExtinf(ch));
        lines.push(channelPlayUrl(base, ch, line));
      }
    }
    const m3u = lines.join('\n') + '\n';
    const stamp = new Date().toISOString().slice(0, 10);
    const scopeTag = scope === 'selected' ? 'selected' : scope === 'search' ? 'search' : 'all';
    const fname = `xte-channels-${stamp}-${scopeTag}-${list.length}.m3u`;
    log('info', '频道导出', { scope, line, raw, count: list.length, includeDisabled });
    return sendText(res, 200, 'application/vnd.apple.mpegurl; charset=utf-8', m3u, {
      'Content-Disposition': `attachment; filename="${fname}"`,
    });
  }

  let cm = p.match(/^\/api\/channels\/([^/]+)$/);
  if (cm && method === 'PATCH') {
    const id = cm[1];
    const ch = channels.find((c) => c.id === id);
    if (!ch) return sendJson(res, 404, { error: 'not found' });
    const body = JSON.parse(await readBody(req));
    for (const k of ['name', 'tvgId', 'tvgName', 'logo', 'group', 'url', 'enabled']) {
      if (body[k] !== undefined) ch[k] = body[k];
    }
    persistChannels();
    return sendJson(res, 200, ch);
  }

  // 日志
  if (p === '/api/logs' && method === 'GET') {
    const level = parsed.query.level;
    let out = logs;
    if (level) out = out.filter((l) => l.level === level);
    return sendJson(res, 200, out.slice(-parseInt(parsed.query.limit || '200', 10)));
  }
  if (p === '/api/logs/export' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="xte-logs.txt"',
    });
    res.end(logs.map((l) => {
      const ts = new Date(l.t).toISOString();
      let line = `[${ts}] ${l.level.toUpperCase()} ${l.msg}`;
      if (l.extra) line += ' ' + safeStringify(l.extra);
      return line;
    }).join('\n'));
    return;
  }

  return sendJson(res, 404, { error: 'not found' });
}

// 主播放列表（/playlist.m3u 等兼容路径）：每频道一个 /proxy/m3u8?url=...，统一智能缓冲
function serveMainPlaylist(req, res, parsed) {
  const host = req.headers.host || ('localhost:' + PORT);
  const proto = (req.headers['x-forwarded-proto'] || 'http').toString().split(',')[0];
  const base = proto + '://' + host;

  const out = ['#EXTM3U', '#PLAYLIST:XTE-IPTV'];
  const allowAll = String(parsed.query.multi || '') === 'all';
  for (const c of dedupeChannels(channels, allowAll)) {
    if (c.enabled === false) continue;
    const name = c.name || c.tvgName || 'Unknown';
    const attr = [];
    if (c.tvgId) attr.push(`tvg-id="${c.tvgId}"`);
    attr.push(`tvg-name="${name}"`);
    if (c.logo) attr.push(`tvg-logo="${c.logo}"`);
    if (c.group) attr.push(`group-title="${c.group}"`);
    out.push(`#EXTINF:-1 ${attr.join(' ')},${name}`);
    // v5.2.1：优先 /play/{id}.m3u8（走会话缓冲内核），渐进式媒体直接给代理直链
    out.push(channelPlayUrl(base, c, ''));
  }
  res.writeHead(200, {
    'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache',
  });
  res.end(out.join('\n') + '\n');
  log('info', '主播放列表请求 ' + out.filter((l) => l.startsWith('#EXTINF')).length + ' 频道');
}

async function servePlaylist(req, res, parsed, lineHint) {
  const q = parsed.query || {};
  const targetUrl = q.url;
  if (!targetUrl) return sendJson(res, 400, { error: 'missing url' });
  const chan = channels.find((c) => c.url === targetUrl) || null;

  // v5.2.4 多源优选：同一频道有多个源时，当前播的不是组内最优源就直接 302 过去
  // （只对 /play/<id>.m3u8 入口生效，避免影响 /proxy/m3u8 的嵌套子清单；gsw=1 防循环）
  if (chan && !q.gsw && redirectToGroupPeer(req, res, chan, lineHint)) return;

  // v5.2.1：渐进式媒体（mp4/flv/mkv…）不是 HLS，不能当索引解析，直接把媒体本体透传
  // （保留客户端的 Range 头，播放器可拖动进度）。
  if (isProgressiveMedia(targetUrl)) {
    log('info', '渐进式媒体频道直接透传', { channel: (chan && chan.name) || '', url: shortKey(targetUrl) });
    return pipeUpstream(targetUrl, req, res, 'progressive');
  }

  // v4.1 统一智能缓冲：所有播放都经会话预取/容错，m3u8 分片地址改写为带 sid 的代理地址，
  // 既保证外网/跨网客户端可达，又靠后台预取维持长时间流畅。
  const session = getOrCreateSession(targetUrl, chan);
  session.noteClient(req, lineHint);
  session.reqStart();
  session.markViewerActivity();
  res.on('close', () => session.reqEnd());
  try {
    // 非阻塞刷新：已有索引立即返回，后台同步源站，把回源延迟移出播放器关键路径。
    let pl;
    const hasIndex = !!session.playlistRaw;
    if (hasIndex) {
      pl = { segs: session.lastSegs, mediaSeq: session.mediaSeq, targetDuration: session.targetDuration };
      session.refresh().catch(() => {});
    } else {
      pl = await session.refresh();
      session.warmPrefetch(0); // 首载即预热前 N 片
    }
    // 上游内容校验：源站返回错误页/纯文本时，绝不能改写成垃圾 m3u8 丢给播放器
    if (!isHlsPlaylistText(session.playlistRaw)) {
      const brief = String(session.playlistRaw || '').replace(/\s+/g, ' ').trim().slice(0, 160);
      log('warn', '上游未返回 HLS 播放列表，已拒绝输出垃圾清单 session=' + session.id,
        { channel: (chan && chan.name) || '', url: shortKey(targetUrl), brief });
      if (!res.headersSent) {
        // v5.2.4：这条源坏了，记一次失败；达到阈值就 302 到同组下一个可用源
        if (chan && noteGroupFailure(chan, '源站未返回 HLS 播放列表', true) &&
            redirectToGroupPeer(req, res, chan, lineHint)) return;
        res.writeHead(502, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache',
        });
        res.end('# XTE: 源站未返回 HLS 播放列表（频道可能已下线/需要登录/防盗链）\n# ' + brief + '\n');
      }
      return;
    }
    // 分片/子清单基地址：对齐 v4.1.2 行为——播放器用哪个 Host 连上 XTE，
    // 分片就指回哪个 Host。显式配置的线路地址优先；未配置或配置指向回环
    // （FRP/fnOS 网关下常见的 127.0.0.1）时回退到本次请求 Host，保证外网终端可达。
    const base = resolvePlaybackBase(session.line || lineHint, req);
    const rewritten = rewriteMediaPlaylist(
      session.playlistRaw, base, session.id, session.badKeys, targetUrl,
      session.line || lineHint
    );
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-cache',
    });
    res.end(rewritten);
    noteGroupSuccess(chan);
    log('info', 'm3u8 索引返回 session=' + session.id,
      { channel: (chan && chan.name) || '', line: session.line || lineHint || '',
        base, host: req.headers.host || '', ip: session.clientIp,
        terminal: session.terminal, segs: pl.segs.length, seq: session.mediaSeq,
        bad: session.badKeys.size, cached: hasIndex,
        buffered: session.segs.size, hit: session.stats.hit, miss: session.stats.miss,
        prefetched: session.stats.prefetched, fail: session.stats.fail,
        memMB: Math.round(process.memoryUsage().rss / 1024 / 1024) });
  } catch (e) {
    log('error', 'm3u8 处理失败，流式兜底 session=' + session.id,
      { channel: (chan && chan.name) || '', type: classifyError(e), error: e.message });
    if (!res.headersSent) {
      if (/^upstream-not-hls/.test(String(e && e.message || ''))) {
        if (chan && noteGroupFailure(chan, '源站未返回 HLS 播放列表', true) &&
            redirectToGroupPeer(req, res, chan, lineHint)) return;
        // 上游给的不是播放列表：回 502 + 一行可读原因，播放器会显示「无法播放」而不是乱解析
        res.writeHead(502, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache',
        });
        res.end('# XTE: 源站未返回 HLS 播放列表\n# ' + String(e.message).slice(0, 200) + '\n');
      } else {
        // v5.2.4：解析/回源异常也可能只是这条源的问题，先看能否切到同组其它源
        if (chan && noteGroupFailure(chan, e.message, true) &&
            redirectToGroupPeer(req, res, chan, lineHint)) return;
        pipeUpstream(targetUrl, req, res, 'm3u8-fallback');
      }
    }
  }
}

async function serveSegment(req, res, parsed) {
  const q = parsed.query || {};
  const targetUrl = q.url;
  const sid = q.sid;
  if (!targetUrl) return sendJson(res, 400, { error: 'missing url' });

  // v5.2.10：渐进式直播（FLV/MP4 直播流）必须原样透传。
  //   旧版把它们当分片处理：数据无限累积进 inflight（实测 24MB/3min），
  //   随后被 sweepInflight() 的 maxInflightMs(180s) 当成「挂死分片」中止 →
  //   播放器收到的是一条被切断的字节流，没有分片可重试，只能定住（凤凰资讯实测每 3 分钟卡一次）。
  //   这类流没有「分片」概念，也不能等结束，任何按年龄/总量的强杀都是错的。
  //   ⚠️ 判定必须排除「.ts 分片」：PROGRESSIVE_RE 里含 ts（为兼容「单文件 TS 直播」频道），
  //   而 HLS 分片也叫 xxx.hls.ts —— 直接用它判会把所有 TS 分片都踢出缓冲链路（实测命中过）。
  //   所以只有「扩展名不是 .ts」或「这个 URL 本身就是某个频道的源地址」才算直播流。
  const chanOfTarget = channels.find((c) => c.url === targetUrl) || null;
  if (isProgressiveMedia(targetUrl) && (!/\.ts(\?|$)/i.test(targetUrl) || chanOfTarget)) {
    log('info', '渐进式媒体直接透传（直播流不缓存）',
      { channel: (chanOfTarget && chanOfTarget.name) || '', url: shortKey(targetUrl) });
    return pipeUpstream(targetUrl, req, res, 'progressive-seg');
  }

  // 通过 sid 找会话；找不到（服务重启后播放器沿用旧 sid、或会话已被回收）时，
  // 按分片 URL 反查频道并重建会话，继续走缓冲链路；只有实在匹配不到频道才纯透传兜底。
  let session = null;
  if (sid) {
    for (const s of sessions.values()) {
      if (s.id === sid) { session = s; break; }
    }
  }
  if (!session) {
    const chanByUrl = channels.find((c) => c.url === targetUrl);
    if (chanByUrl) {
      session = getOrCreateSession(targetUrl, chanByUrl);
      log('warn', '分片请求未找到 sid 会话，已按 URL 重建 session',
        { sid: sid || '', channel: chanByUrl.name || '', newSid: session.id });
    }
  }
  if (!session) {
    log('warn', '分片请求无对应会话且未匹配频道，纯透传兜底', { sid: sid || '', url: shortKey(targetUrl) });
    return pipeUpstream(targetUrl, req, res, 'ts-fallback');
  }

  session.noteClient(req);
  session.reqStart();
  session.markViewerActivity();
  res.on('close', () => session.reqEnd());
  const key = segKey(targetUrl);

  // 命中缓存：立即返回，零等待
  const cached = session.get(key);
  if (cached) {
    session.stats.hit++;
    session.touch();
    session.lastSegServedAt = Date.now();
    res.writeHead(200, {
      'Content-Type': cached.contentType || 'video/mp2t',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-cache',
      'Content-Length': cached.buffer.length,
    });
    res.end(cached.buffer);
    session.prefetchAhead(targetUrl);
    log('info', '分片命中 session=' + session.id,
      { channel: (session.chan && session.chan.name) || '', key: shortKey(key),
        size: cached.buffer.length, buffered: session.segs.size,
        hit: session.stats.hit, miss: session.stats.miss, prefetched: session.stats.prefetched,
        ip: session.clientIp, terminal: session.terminal });
    return;
  }

  // 未命中：流式回源——收到首个数据块立即写给播放器（降低 TTFB，避免转圈圈），
  // 同时边下边缓存，供下一次命中/预取使用。失败则走重试。
  session.stats.miss++;
  const t0 = Date.now();
  try {
    await session.streamSegmentToClient(targetUrl, res);
    session.lastSegServedAt = Date.now();
    // 走到这里说明响应头已发送且流式成功（缓存写入在 streamSegmentToClient 内完成）
    session.noteSuccess();
    session.touch();
    session.prefetchAhead(targetUrl);
    log('info', '分片流式回源完成 session=' + session.id,
      { channel: (session.chan && session.chan.name) || '', key: shortKey(key),
        costMs: Date.now() - t0, ip: session.clientIp, terminal: session.terminal,
        buffered: session.segs.size, hit: session.stats.hit, miss: session.stats.miss,
        fail: session.stats.fail, memMB: Math.round(process.memoryUsage().rss / 1024 / 1024) });
  } catch (e) {
    if (!res.headersSent) {
      // 流式还没发头：走重试（miss 已计一次，重试内只计 fail/success）
      try {
        const buffer = await session.fetchSegmentWithRetry(targetUrl);
        if (!res.headersSent) {
          res.writeHead(200, {
            'Content-Type': 'video/mp2t',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-cache',
            'Content-Length': buffer.length,
          });
          res.end(buffer);
        }
        session.noteSuccess();
        session.touch();
        session.prefetchAhead(targetUrl);
        log('warn', '分片流式失败后重试成功 session=' + session.id,
          { channel: (session.chan && session.chan.name) || '', key: shortKey(key),
            costMs: Date.now() - t0, size: buffer.length, error: e.message });
      } catch (e2) {
        session.stats.fail++;
        session.noteFailure();
        session.badKeys.add(key);
        // v5.2.4：分片连续拉不到多半是这条源塌了，计票等下次索引请求自动切源
        if (session.chan && session.consecutiveFail >= 3) {
          noteGroupFailure(session.chan, '分片连续失败(' + session.consecutiveFail + ')');
        }
        log('error', '分片彻底失败，标记坏片并插 discontinuity session=' + session.id,
          { channel: (session.chan && session.chan.name) || '', key: shortKey(key),
            type: classifyError(e2), error: e2.message, costMs: Date.now() - t0,
            fails: session.consecutiveFail, ip: session.clientIp,
            memMB: Math.round(process.memoryUsage().rss / 1024 / 1024) });
        if (!res.headersSent) {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
          res.end();
        }
      }
    } else {
      // 头已发但流出错：只能结束连接，让播放器自行重试
      session.stats.fail++;
      session.noteFailure();
      log('error', '分片流式传输中断 session=' + session.id,
        { channel: (session.chan && session.chan.name) || '', key: shortKey(key),
          type: classifyError(e), error: e.message, costMs: Date.now() - t0 });
      try { res.end(); } catch {}
    }
  }
}





// ---------------------------------------------------------------------------
// 静态文件服务（管理界面）
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveAuthPage(req, res) {
  const setup = setupRequired();
  const title = setup ? 'XTE 初始化' : 'XTE 管理登录';
  const intro = setup
    ? '首次使用，请设置管理员用户名和密码。<br>设置后管理后台需登录，播放地址带访问令牌。'
    : '请输入管理用户名和密码登录。'
  const btn = setup ? '设 置 并 进 入' : '登 录';
  const pass2 = setup
    ? '<label>确认密码</label><input id="p2" type="password" autocomplete="new-password">'
    : '';
  const act = setup ? 'setup' : 'login';
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:"Microsoft YaHei",system-ui,sans-serif;background:linear-gradient(135deg,#0f172a,#1e293b);min-height:100vh;display:flex;align-items:center;justify-content:center;color:#e2e8f0}
.box{background:#1e293b;border:1px solid #334155;border-radius:16px;padding:36px 32px;width:360px;box-shadow:0 20px 60px rgba(0,0,0,.4)}
h1{font-size:22px;margin-bottom:6px} .tip{color:#94a3b8;font-size:13px;margin-bottom:24px;line-height:1.6}
label{display:block;font-size:13px;color:#cbd5e1;margin:14px 0 6px}
input{width:100%;background:#0f172a;border:1px solid #334155;border-radius:8px;color:#e2e8f0;padding:11px 13px;font-size:14px;outline:none}
input:focus{border-color:#3b82f6}
button{margin-top:24px;width:100%;background:#3b82f6;border:0;color:#fff;padding:12px;border-radius:8px;font-size:15px;cursor:pointer}
button:hover{background:#2f6fe0}
.err{color:#f87171;font-size:13px;margin-top:12px;min-height:18px;text-align:center}
</style></head><body>
<div class="box">
  <h1>${title}</h1>
  <div class="tip">${intro}</div>
  <label>用户名</label><input id="u" autocomplete="username">
  <label>密码</label><input id="p" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}">
  ${pass2}
  <button onclick="submit()">${btn}</button>
  <div class="err" id="err"></div>
</div>
<script>
async function submit(){
  const u=document.getElementById('u').value.trim();
  const pw=document.getElementById('p').value;
  const err=document.getElementById('err'); err.textContent='';
  if(!u){err.textContent='请填写用户名';return;}
  if(pw.length<6){err.textContent='密码至少 6 位';return;}
  const body={username:u,password:pw};
  if('${act}'==='setup'){
    const p2=document.getElementById('p2').value;
    if(p2!==pw){err.textContent='两次输入的密码不一致';return;}
  }
  try{
    const r=await fetch('/api/auth/${act}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const j=await r.json();
    if(j.ok&&j.token){localStorage.setItem('xte_token',j.token);location.href='/';}
    else err.textContent=j.error||'操作失败';
  }catch(e){err.textContent='连接失败：'+e;}
}
document.getElementById('p').addEventListener('keydown',e=>{if(e.key==='Enter')submit();});
const _p2=document.getElementById('p2'); if(_p2) _p2.addEventListener('keydown',e=>{if(e.key==='Enter')submit();});
</script></body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  return res.end(html);
}

function serveStatic(req, res, parsed) {
  let rel = parsed.pathname === '/' ? '/index.html' : parsed.pathname;
  // 防目录穿越
  rel = decodeURIComponent(rel).replace(/\.\./g, '');
  const filePath = path.join(WWW_DIR, rel);
  if (!filePath.startsWith(WWW_DIR)) {
    res.writeHead(403); return res.end('forbidden');
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<h1>404</h1>');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

// ---------------------------------------------------------------------------
// HTTP 服务器与路由
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const parsed = urlParse(req.url);
  const p = parsed.pathname;
  res.setHeader('Server', 'XTE-IPTV/' + APP_VERSION);

  // CORS 预检
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': '*',
    });
    return res.end();
  }

  try {
    // 健康检查
    if (p === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('ok');
    }

    // v5.2.6：播放链路鉴权（商店审核要求「补充访问鉴权」）
    const isPlayReq = p === '/m3u' || p === '/m3u8' || p === '/playlist.m3u' || p === '/play' ||
      p.startsWith('/m3u/') || p.startsWith('/play/') || p.startsWith('/proxy/');
    if (isPlayReq && req.method === 'GET') {
      // 全新安装（还没有任何频道）必须先在页面上设置管理员账号；
      // 老用户升级时频道已存在，为不打断正在使用的电视订阅，放行已配置的模式（默认 off）。
      if (setupRequired() && channels.length === 0) {
        return sendText(res, 503, 'text/plain; charset=utf-8',
          '# XTE-IPTV: 尚未设置管理员账号\n' +
          '# 请先用浏览器打开 http://<NAS地址>:' + PORT + '/ 设置用户名和密码，之后播放地址才可用。\n');
      }
      if (!checkPlayAccess(req, parsed)) {
        log('warn', '播放请求未通过鉴权', { path: p, ip: clientIp(req) });
        return sendPlayDenied(req, res);
      }
    }

    // 多线路固定路径（对标 xTeVe，PC 客户端依赖）：/m3u/inner|ipv6|frp|all.m3u8
    const lineMatch = /^\/m3u\/(inner|ipv6|frp|all)\.m3u8?$/i.exec(p);
    if (lineMatch && req.method === 'GET') {
      const kind = lineMatch[1].toLowerCase();
      const bases = getLineBases();
      // v5.2.4：默认按「同名多源优选」去重，?multi=all 输出全部源
      const allowAll = String(parsed.query.multi || '') === 'all';
      let text = '';
      if (kind === 'all') {
        if (!config.mergeLines) return sendText(res, 404, 'text/plain; charset=utf-8', '合并列表未启用');
        text = buildMergedPlaylist(bases, channels, allowAll);
      } else {
        const base = resolvePlaybackBase(kind, req);
        const bases = getLineBases();
        if (!bases[kind]) {
          log('info', '/m3u/' + kind + ' 线路未配置，回退使用请求 Host 生成列表',
            { line: kind, host: req.headers.host || '', ip: clientIp(req) });
        }
        const item = buildLinePlaylist(base, channels, kind, allowAll);
        if (item.skipped > 0) log('info', '/m3u/' + kind + ' 跳过 ' + item.skipped + ' 个停用频道');
        text = item.text;
      }
      const gsum = groupsSummary();
      log('info', '多线路列表请求 /m3u/' + kind, {
        channels: channels.filter((c) => c.enabled !== false).length,
        multiGroups: gsum.multi, deduped: allowAll ? 0 : gsum.involved - gsum.multi,
        output: text.split('\n').filter((l) => l && !l.startsWith('#')).length,
      });
      return sendText(res, 200, 'audio/x-mpegurl; charset=utf-8', text,
        { 'Content-Disposition': `inline; filename="${kind}.m3u8"` });
    }

    // 兼容旧路径：/playlist.m3u、/m3u（按当前请求 Host 生成单线路）
    if ((p === '/playlist.m3u' || p === '/m3u' || p === '/m3u8' || p === '/m3u/playlist.m3u') && req.method === 'GET') {
      const host = req.headers.host || ('localhost:' + PORT);
      const base = 'http://' + host;
      const item = buildLinePlaylist(base, channels, '', String(parsed.query.multi || '') === 'all');
      return sendText(res, 200, 'audio/x-mpegurl; charset=utf-8', item.text);
    }

    // 单频道播放：/play/{id}.m3u8（PC 客户端按此路径请求）
    const playMatch = /^\/play\/([A-Za-z0-9_-]+)\.m3u8?$/i.exec(p);
    if (playMatch && req.method === 'GET') {
      const ch = channels.find((c) => c.id === playMatch[1]);
      if (!ch) return sendText(res, 404, 'text/plain; charset=utf-8', 'channel not found');
      // 复用 servePlaylist，构造 url 参数；优先用播放列表里携带的 ?line=
      parsed.query.url = ch.url;
      const qLine = parsed.query.line ? String(parsed.query.line).toLowerCase() : '';
      const line = (qLine === 'inner' || qLine === 'ipv6' || qLine === 'frp') ? qLine : detectLine(req);
      req._xteLine = line;
      req._xtePlayEntry = true;   // v5.2.4：/play 入口允许做多源优选 302
      return await servePlaylist(req, res, parsed, line);
    }
    if (p === '/play' && req.method === 'GET') {
      const id = parsed.query.ch;
      const ch = channels.find((c) => c.id === id);
      if (!ch) return sendText(res, 404, 'text/plain; charset=utf-8', 'channel not found');
      parsed.query.url = ch.url;
      // 以本次请求的 Host/IP 判定线路并固化到 req，后续分片请求沿用
      const qLine = parsed.query.line ? String(parsed.query.line).toLowerCase() : '';
      req._xteLine = (qLine === 'inner' || qLine === 'ipv6' || qLine === 'frp') ? qLine : detectLine(req);
      req._xtePlayEntry = true;
      return await servePlaylist(req, res, parsed, req._xteLine);
    }

    if (p === '/proxy/m3u8' || p.startsWith('/proxy/m3u8/')) {
      req._xteLine = detectLine(req);
      return await servePlaylist(req, res, parsed, req._xteLine);
    }
    if (p === '/proxy/ts' || p.startsWith('/proxy/ts/')) {
      req._xteLine = detectLine(req);
      return await serveSegment(req, res, parsed);
    }
    if (p.startsWith('/api/')) {
      // v5.2.6：首次使用必须先在页面上设置管理员账号（未设置前除认证接口外一律拒绝）
      const authApi = p === '/api/auth/login' || p === '/api/auth/status' ||
        (p === '/api/auth/setup' && setupRequired());
      if (!authApi) {
        if (setupRequired()) {
          return sendJson(res, 401, { error: '首次使用请先设置管理员账号', setupRequired: true, needAuth: true });
        }
        if (config.authEnabled && !isAuthenticated(req, parsed)) {
          return sendJson(res, 401, { error: '未登录或会话已过期', needAuth: true });
        }
      }
      return await handleApi(req, res, parsed);
    }
    // 管理界面静态资源：未登录（或还没设密码）时返回登录/初始化页
    if (setupRequired() || (config.authEnabled && !isAuthenticated(req, parsed))) {
      return serveAuthPage(req, res);
    }
    return serveStatic(req, res, parsed);
  } catch (e) {
    log('error', '请求处理异常 ' + p, { error: e.message, stack: e.stack });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal', message: e.message }));
    } else {
      try { res.end(); } catch {}
    }
  }
});

server.on('clientError', (err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
});

// v5.2.7：热切换服务端口。失败（端口被占用等）自动切回旧端口并把 config.port 还原，
// 保证「改错端口也能从旧地址进后台」。
function switchPort(nextPort) {
  const prevPort = PORT;
  if (nextPort === prevPort) return;
  const revert = (reason) => {
    log('error', '切换服务端口失败，已回滚', { to: nextPort, from: prevPort, reason });
    delete config.port;
    persistConfig();
    try { server.listen(prevPort, BIND_HOST); } catch (e) { log('error', '回滚旧端口失败', { err: e.message }); }
  };
  const onListenError = (e) => {
    server.removeListener('error', onListenError);
    revert(e && e.message ? e.message : 'listen error');
  };
  server.once('error', onListenError);
  try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (e) { /* ignore */ }
  server.close(() => {
    try {
      server.listen(nextPort, BIND_HOST, () => {
        server.removeListener('error', onListenError);
        PORT = nextPort;
        followLinePorts([prevPort, ENV_PORT], nextPort);
        persistConfig();
        log('info', '服务端口已切换', { from: prevPort, to: nextPort });
      });
    } catch (e) {
      server.removeListener('error', onListenError);
      revert(e.message);
    }
  });
}

// 双栈监听：绑定 '::' 在 Linux 默认 net.ipv6.bindv6only=0 下同时接受 IPv4 与 IPv6，
// 修复 v4.1 之前只监听 0.0.0.0 导致 IPv6/FRP(v6) 链路无法连接的问题。
const BIND_HOST = process.env.XTE_BIND_HOST || '::';
server.listen(PORT, BIND_HOST, () => {
  const addrs = server.address();
  log('info', 'XTE-IPTV v' + APP_VERSION + ' 启动', {
    port: PORT,
    bind: BIND_HOST,
    listenAddr: addrs,
    mode: 'smart',
    dataDir: DATA_DIR,
    channels: channels.length,
    sources: sources.length,
    node: process.version,
  });
  // 关键运行参数写入日志，便于从日志直接判断卡顿是否与配置有关
  log('info', '缓冲与回源参数', {
    cacheWindow: config.cacheWindow,
    prefetchAhead: config.prefetchAhead,
    refreshMinIntervalMs: config.refreshMinIntervalMs,
    keepAliveIntervalMs: config.keepAliveIntervalMs,
    segmentTtlMs: config.segmentTtlMs,
    sessionTtlMs: config.sessionTtlMs,
    segRetry: config.segRetry,
    segRetryIntervalMs: config.segRetryIntervalMs,
  });
  const bases = getLineBases();
  if (playAuthUpgraded) {
    log('warn', '从旧版本升级：播放地址鉴权暂保持关闭（已有电视订阅地址继续可用）；如需防护请在「设置 → 播放地址鉴权」开启');
  } else if (playAuthRequired()) {
    log('info', '播放地址鉴权已开启：播放列表/分片需带访问令牌（登录后台首页可复制带令牌的地址）', { mode: config.playAuth });
  }
  log('info', '线路基地址', {
    inner: bases.inner || '(未启用)',
    ipv6: bases.ipv6 || '(未启用/未填 host)',
    frp: bases.frp || '(未启用/未填 host)',
  });
  // 启动时若有源但无频道，自动刷新一次
  if (sources.length && !channels.length) {
    refreshAllSources().catch(() => {});
  }
});

process.on('uncaughtException', (e) => log('error', 'uncaughtException', { error: e.message, stack: e.stack }));
process.on('unhandledRejection', (e) => log('error', 'unhandledRejection', { error: String(e) }));
