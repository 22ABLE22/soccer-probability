#!/usr/bin/env node
/*!
 * 抓取联赛赛程 -> data/*.json
 *
 * 仅在 GitHub Actions 里运行（见 .github/workflows/refresh-data.yml）。
 * 网站本身是纯前端，不依赖这个脚本。
 *
 *   node bin/fetch-all.js
 */
'use strict';

// GitHub Actions 的日志按 UTF-8 解析，但 Node 在 Linux runner 上按管道编码
// 输出中文会变成乱码。这里统一用 UTF-8 Buffer 写 stdout。
const out = (s) => process.stdout.write(Buffer.from(String(s), 'utf8'));
const outln = (s) => out((s == null ? '' : s) + '\n');

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const https = require('https');
const http = require('http');
const { URL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'data');

/* ------------------------------------------------------------------ *
 * 联赛清单：cid 为懂球帝的联赛编号
 * ------------------------------------------------------------------ */
/* 同分排名规则（各联赛不同，必须分别配置）
 *
 * 中超 / 中甲（中国足协规程）：
 *   相互比赛积分 → 相互比赛净胜球 → 相互比赛进球 → 总净胜球 → 总进球 → ...
 *
 * 英超：总积分 → 总净胜球 → 总进球 →（若涉及冠军/降级/欧战）相互战绩
 *   由于我们的场景正好涉及冠军与降级，故把 h2h 放在 gd 之前会失真；
 *   严格做法是「先 gd/gf，再 h2h」。这里采用 gd → gf → h2h 的顺序。
 *
 * 西甲：两队同分先看相互战绩净胜球；多队同分看相互积分与相互净胜球；
 *   之后才用总净胜球、总进球。这里用 h2h 优先。
 *
 * 意甲：相互积分 → 相互净胜球 → 总净胜球 → 总进球。h2h 优先。
 *
 * 德甲：总净胜球 → 总进球 → 相互积分 → 相互进球 → 相互客场进球。
 *   gd 优先于 h2h。
 *
 * 法甲：总净胜球 → 总进球 → 附加赛。gd 优先。
 */
const LEAGUES = [
  // 中甲 2026 赛季常规赛 30 轮已全部踢完（240/240），赛季结束不再每日抓取。
  // 新赛季赛程公布后，把 closed 去掉并改 season 即可恢复抓取。
  { key: 'china-l1', cid: 129, name: '中甲', season: '2026', promotion: 2, relegation: 2,
    closed: true,
    tiebreak: ['points', 'h2hPoints', 'h2hGd', 'h2hGf', 'gd', 'gf', 'wins'] },
  // 中超 2026 赛季 30 轮也全部踢完（240/240），同样暂停每日抓取。
  // 新赛季赛程公布后去掉 closed 并改 season 即可恢复。
  { key: 'csl', cid: 43, name: '中超', season: '2026', relegation: 2,
    closed: true,
    extraSlots: [{ from: 1, to: 3, type: 'afc', label: '亚冠区' }],
    tiebreak: ['points', 'h2hPoints', 'h2hGd', 'h2hGf', 'gd', 'gf', 'wins'] },
  // 欧洲五大联赛：有 espn 字段就走 ESPN（见 fetchLeagueEspn），cid 仅作为历史来源记录保留。
  // 中超若要迁到 ESPN 可加 espn: 'chn.1'（中甲没有对应频道，只能继续用懂球帝）。
  { key: 'epl', cid: 4, espn: 'eng.1', name: '英超', season: '2026-27', relegation: 3,
    extraSlots: [{ from: 1, to: 4, type: 'ucl', label: '欧冠区' }, { from: 5, to: 5, type: 'uel', label: '欧联区' }],
    tiebreak: ['points', 'gd', 'gf', 'h2hPoints', 'h2hAwayGoals', 'wins'] },
  { key: 'laliga', cid: 3, espn: 'esp.1', name: '西甲', season: '2026-27', relegation: 3,
    extraSlots: [{ from: 1, to: 4, type: 'ucl', label: '欧冠区' }, { from: 5, to: 6, type: 'uel', label: '欧联/欧协' }],
    tiebreak: ['points', 'h2hPoints', 'h2hGd', 'h2hGf', 'gd', 'gf', 'wins'] },
  { key: 'seriea', cid: 9, espn: 'ita.1', name: '意甲', season: '2026-27', relegation: 3,
    extraSlots: [{ from: 1, to: 4, type: 'ucl', label: '欧冠区' }, { from: 5, to: 6, type: 'uel', label: '欧联/欧协' }],
    tiebreak: ['points', 'h2hPoints', 'h2hGd', 'h2hGf', 'gd', 'gf', 'wins'] },
  { key: 'bundesliga', cid: 5, espn: 'ger.1', name: '德甲', season: '2026-27', relegation: 2, relegationPlayoff: 1,
    extraSlots: [{ from: 1, to: 4, type: 'ucl', label: '欧冠区' }, { from: 5, to: 5, type: 'uel', label: '欧联区' }],
    tiebreak: ['points', 'gd', 'gf', 'h2hPoints', 'h2hGf', 'h2hAwayGoals', 'wins'] },
  { key: 'ligue1', cid: 12, espn: 'fra.1', name: '法甲', season: '2026-27', relegation: 2, relegationPlayoff: 1,
    extraSlots: [{ from: 1, to: 4, type: 'ucl', label: '欧冠区' }],
    tiebreak: ['points', 'gd', 'gf', 'wins'] }
];

/* ------------------------------------------------------------------ *
 * HTTP（带重试）
 * 懂球帝对机房 IP 有反爬，偶发 567 / 403 / 429，重试通常能过。
 * ------------------------------------------------------------------ */
const RETRYABLE = new Set([403, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 567]);
// 反爬类状态码：这几类说明是「请求太快/机房 IP 被临时限流」，
// 1.5 秒的重试几乎必然继续被拦，必须等更久（见 request()）。
const ANTIBOT = new Set([403, 429, 567]);

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* 轮换 UA：机房 IP 更容易被识别，用几组常见浏览器 UA 轮换能降低被拦概率 */
const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 Edg/125.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:126.0) Gecko/20100101 Firefox/126.0'
];
let uaCursor = 0;

/* 记录最近一次响应的特征，便于诊断"内容异常" */
const lastResponse = { url: null, status: null, bytes: 0, hasSchedule: false, hasHtml: false, title: '' };

function buildHeaders(url) {
  const ua = UA_POOL[uaCursor++ % UA_POOL.length];
  const h = {
    'User-Agent': ua,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-User': '?1',
    'Connection': 'close'
  };
  // 站内跳转带上 Referer，更像自然浏览
  if (url.indexOf('tab=') >= 0) {
    h['Referer'] = 'https://www.dongqiudi.com/data';
  }
  return h;
}

function describeResponse(html) {
  const titleM = /<title[^>]*>([^<]*)<\/title>/i.exec(html || '');
  return {
    bytes: (html || '').length,
    hasSchedule: (html || '').indexOf('dp-schedule-row') >= 0,
    hasHtml: (html || '').indexOf('<html') >= 0,
    title: titleM ? decode(titleM[1]).trim().slice(0, 40) : ''
  };
}

function requestOnce(url, timeoutMs) {
  const u = new URL(url);
  const mod = u.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      headers: buildHeaders(url),
      timeout: timeoutMs || 30000
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(requestOnce(new URL(res.headers.location, url).toString(), timeoutMs));
      }
      if (res.statusCode !== 200) {
        res.resume();
        const err = new Error('HTTP ' + res.statusCode);
        err.status = res.statusCode;
        return reject(err);
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        // 服务器可能返回压缩内容（gzip / deflate / br），必须解压后再当文本处理
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc === 'gzip' || enc === 'x-gzip') {
            buf = zlib.gunzipSync(buf);
          } else if (enc === 'deflate') {
            try { buf = zlib.inflateSync(buf); }
            catch (e) { buf = zlib.inflateRawSync(buf); }
          } else if (enc === 'br') {
            buf = zlib.brotliDecompressSync(buf);
          }
        } catch (e) {
          return reject(new Error('解压失败(' + enc + '): ' + e.message));
        }
        resolve(buf.toString('utf8'));
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 带指数退避的重试。
 * @param {string} url
 * @param {object} opts { attempts, timeoutMs, label }
 */
async function request(url, opts) {
  const o = opts || {};
  const attempts = o.attempts || 4;
  const timeoutMs = o.timeoutMs || 30000;
  let lastErr;

  for (let i = 1; i <= attempts; i++) {
    try {
      return await requestOnce(url, timeoutMs);
    } catch (e) {
      lastErr = e;
      const retryable = e.status == null || RETRYABLE.has(e.status);
      if (i === attempts || !retryable) break;
      // 普通错误 1.5s、2.7s、4.9s… 就行；
      // 反爬（403/429/567）与网络超时必须等更久，短退避只会原地继续被拦：
      // 6s、12s、24s（带 ±25% 抖动，避免固定节奏被识别）。
      let wait;
      if (ANTIBOT.has(e.status) || e.status == null) {
        const base = 6000 * Math.pow(2, i - 1);
        wait = Math.round(base * (0.75 + Math.random() * 0.5));
      } else {
        wait = Math.round(1500 * Math.pow(1.8, i - 1));
      }
      if (o.label) out('[retry ' + i + '/' + (attempts - 1) + ' ' + wait + 'ms' +
        (ANTIBOT.has(e.status) ? ' 反爬' : '') + '] ');
      await sleep(wait);
    }
  }
  throw lastErr;
}

/* ------------------------------------------------------------------ *
 * 解析
 * ------------------------------------------------------------------ */
const decode = s => String(s)
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

const pick = (s, re) => { const m = re.exec(s); return m ? m[1] : ''; };

// 占位队名：淘汰赛/附加赛对手未定时懂球帝会写「待定」之类。
// 这些不是真实球队，不能进 teams，也不能算进常规赛积分榜。
const PLACEHOLDER_TEAM = /^(待定|未定|未知|暂无|待定球队|待定中|TBD|TBA|TBC|N\/A|--?)$/i;
const isPlaceholderTeam = n => PLACEHOLDER_TEAM.test(decode(String(n || '')).trim());

function parseScheduleHtml(html) {
  const rows = [];
  const tokenRe = /<div class="dp-schedule-group__title[^"]*"[^>]*>([\s\S]*?)<\/div>|<a href="\/match\/(\d+)" class="dp-schedule-row"[\s\S]*?<\/a>/g;
  let round = null, roundIndex = 0, m;

  while ((m = tokenRe.exec(html)) !== null) {
    if (m[1] != null) {
      const text = decode(m[1].replace(/<[^>]+>/g, '')).trim();
      roundIndex += 1;
      const num = /第\s*(\d+)\s*轮/.exec(text);
      round = num ? Number(num[1]) : roundIndex;
      continue;
    }
    const block = m[0];
    const id = m[2];
    const time = pick(block, /dp-schedule-row__time[^>]*>([^<]*)</);
    const status = pick(block, /dp-schedule-row__status[^>]*>([^<]*)</);
    const home = pick(block, /team--home[^>]*>([^<]*)</);
    const away = pick(block, /team--away[^>]*>([^<]*)</);
    const score = pick(block, /dp-schedule-row__score[^>]*>([^<]*)</);
    if (!home || !away) continue;
    // 附加赛/淘汰赛的对阵在对手未确定时，懂球帝会写「待定」。
    // 这类比赛不属于常规赛积分榜：若混进来会凭空多出一支"球队"，
    // 导致球队数、每轮场次、积分榜行数全部对不上（中甲第31轮的附加赛就是这样）。
    if (isPlaceholderTeam(home) || isPlaceholderTeam(away)) continue;

    let homeGoals = null, awayGoals = null;
    const sm = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(decode(score || ''));
    if (sm) { homeGoals = Number(sm[1]); awayGoals = Number(sm[2]); }

    const st = (status || '').trim();

    // 状态判定：
    //   已结束 / 完场        -> 计入积分
    //   进行中 90' / 中场    -> 进行中，比分是暂时的，按"未赛"处理
    //   未开始 / 空 + 无比分 -> 未赛
    const live = /进行中|中场|补时|^\d+'/.test(st);
    const finished = !live && sm != null && (st.indexOf('已结束') >= 0 || st === '');

    rows.push({
      id, round,
      date: (time || '').trim() || null,
      home: decode(home).trim(),
      away: decode(away).trim(),
      // 进行中的比赛不保留临时比分，避免被当成最终结果计入积分
      homeGoals: finished ? homeGoals : null,
      awayGoals: finished ? awayGoals : null,
      played: finished,
      live: live || undefined,
      rawStatus: st || undefined
    });
  }
  return rows;
}

function parseStandingsHtml(html) {
  const out = [];
  const rowRe = /<tr class="dp-row"[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = rowRe.exec(html)) !== null) {
    const block = m[1];
    const tds = [];
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
    let t;
    while ((t = tdRe.exec(block)) !== null) tds.push(t[1]);
    if (tds.length < 9) continue;

    const nm = /<a href="\/team\/\d+"[^>]*>([^<]+)<\/a>/.exec(block);
    if (!nm) continue;

    const num = i => {
      const v = decode(tds[i].replace(/<[^>]+>/g, '')).trim().replace('+', '');
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const gfa = decode(tds[6].replace(/<[^>]+>/g, '')).trim().split('/');

    out.push({
      rank: num(0),
      name: decode(nm[1]).trim(),
      played: num(1), wins: num(2), draws: num(3), losses: num(4),
      gf: gfa.length === 2 ? Number(gfa[0]) : null,
      ga: gfa.length === 2 ? Number(gfa[1]) : null,
      gd: num(7), points: num(8)
    });
  }
  return out;
}

/** 由官方积分榜反推罚分 */
function applyDeductions(league, official) {
  if (!official || !official.length) return [];
  const byName = new Map(official.map(r => [r.name, r]));
  const computed = new Map(league.teams.map(t => [t.id, 0]));
  const P = league.points || { win: 3, draw: 1, loss: 0 };

  for (const m of league.matches) {
    if (!m.played) continue;
    if (m.homeGoals > m.awayGoals) {
      computed.set(m.home, computed.get(m.home) + P.win);
      computed.set(m.away, computed.get(m.away) + P.loss);
    } else if (m.homeGoals === m.awayGoals) {
      computed.set(m.home, computed.get(m.home) + P.draw);
      computed.set(m.away, computed.get(m.away) + P.draw);
    } else {
      computed.set(m.away, computed.get(m.away) + P.win);
      computed.set(m.home, computed.get(m.home) + P.loss);
    }
  }

  const rep = [];
  for (const t of league.teams) {
    const off = byName.get(t.id);
    if (!off || off.points == null) continue;
    const diff = computed.get(t.id) - off.points;
    if (diff > 0) { t.deduction = diff; rep.push({ team: t.id, deduction: diff }); }
  }
  return rep;
}

function defaultSlots(n, meta) {
  const promo = meta.promotion || 0;
  const releg = meta.relegation || 0;
  const playoff = meta.relegationPlayoff || 0;
  const slots = [{ from: 1, to: 1, type: 'title', label: '冠军', color: '#ffd54f' }];
  if (promo >= 1) {
    slots.push({
      from: 1, to: promo, type: 'promotion', color: '#2e7d32',
      label: promo === 1 ? '升级' : '升级 (' + promo + ' 席)'
    });
  }
  for (const e of (meta.extraSlots || [])) {
    slots.push({ from: e.from, to: Math.min(n, e.to), type: e.type, label: e.label });
  }
  if (releg > 0) {
    slots.push({
      from: Math.max(1, n - releg - playoff + 1), to: n - playoff,
      type: 'relegation', label: '降级', color: '#c62828'
    });
  }
  if (playoff > 0) {
    slots.push({ from: n - playoff + 1, to: n, type: 'playoff', label: '降级附加赛', color: '#ef6c00' });
  }
  return slots;
}

function rowsToLeague(rows, meta) {
  const names = new Set();
  for (const r of rows) { names.add(r.home); names.add(r.away); }
  const teams = Array.from(names).map(n => ({ id: n, name: n }));
  const matches = rows.map((r, i) => ({
    id: r.id || ('m' + i),
    round: r.round, date: r.date,
    home: r.home, away: r.away,
    homeGoals: r.homeGoals, awayGoals: r.awayGoals,
    played: r.played === true,
    // 进行中的比赛：比分暂不计入，但保留标记供页面提示
    live: r.live === true ? true : undefined
  }));
  const rounds = rows.map(r => r.round).filter(x => x != null);
  const liveCount = rows.filter(r => r.live).length;

  return {
    id: meta.key,
    name: meta.name,
    season: meta.season || '',
    teams,
    matches,
    points: { win: 3, draw: 1, loss: 0 },
    tiebreak: meta.tiebreak || ['points', 'gd', 'gf', 'wins'],
    slots: defaultSlots(teams.length, meta),
    model: {},
    meta: {
      source: 'dongqiudi:' + meta.cid,
      fetchedAt: new Date().toISOString(),
      maxRound: Math.max.apply(null, rounds),
      liveMatches: liveCount || undefined
    }
  };
}

async function fetchLeague(meta) {
  const base = 'https://www.dongqiudi.com/data?cid=' + meta.cid;

  // 抓赛程页。
  // 注意：懂球帝限流时可能返回 200 但内容不是赛程页（验证页/空壳），
  // 这种情况必须当作可重试错误，否则会直接判为"赛程页无数据"。
  let rows = [];
  let lastDesc = null;
  const maxTries = 5;
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    const html = await request(base + '&tab=schedule', {
      label: meta.key, attempts: 2, timeoutMs: 25000
    });
    rows = parseScheduleHtml(html);
    if (rows.length) break;

    lastDesc = describeResponse(html);
    if (attempt === maxTries) {
      // 把响应特征带进错误信息，便于事后判断是限流页、空壳还是结构变更
      throw new Error('赛程页无数据（' + lastDesc.bytes + ' 字节, ' +
        (lastDesc.hasHtml ? '有HTML' : '非HTML') +
        (lastDesc.title ? ', title="' + lastDesc.title + '"' : '') + '）');
    }
    // 2~5.5 秒随机退避，避免固定节奏被识别
    const wait = Math.round((2000 + Math.random() * 3500) * Math.pow(1.5, attempt - 1));
    out('[retry ' + attempt + '/' + (maxTries - 1) + ' ' + wait + 'ms: 内容异常] ');
    await sleep(wait);
  }

  // 联赛之间也随机停顿，降低连续请求的规律性
  await sleep(2500 + Math.random() * 3500);

  const league = rowsToLeague(rows, meta);
  league.meta.url = base;

  // 抓积分榜页：用来反推罚分。
  // 与赛程页同样会遇到"HTTP 200 但内容是验证页/空壳"的限流，必须按内容重试；
  // 另外行数必须等于球队数，否则视为没抓到（宁可沿用旧数据，也不能写空）。
  const nTeams = league.teams.length;
  let official = null;
  let sErr = null;
  const sTries = 4;
  for (let attempt = 1; attempt <= sTries; attempt++) {
    try {
      const sHtml = await request(base + '&tab=standings', {
        label: meta.key + ':standings', attempts: 2, timeoutMs: 25000
      });
      const rows2 = parseStandingsHtml(sHtml);
      if (rows2.length === nTeams) { official = rows2; break; }
      const d = describeResponse(sHtml);
      sErr = new Error('积分榜行数异常（' + rows2.length + '/' + nTeams + ' 行, ' +
        d.bytes + ' 字节' + (d.title ? ', title="' + d.title + '"' : '') + '）');
    } catch (e) {
      sErr = e;
    }
    if (attempt === sTries) break;
    const wait = Math.round((2500 + Math.random() * 4000) * Math.pow(1.6, attempt - 1));
    out('[standings retry ' + attempt + '/' + (sTries - 1) + ' ' + wait + 'ms] ');
    await sleep(wait);
  }

  if (official) {
    league.meta.deductions = applyDeductions(league, official);
    league.meta.officialTable = official;
  } else {
    // 关键：抓不到就不要写入任何 officialTable/deductions 字段，
    // 交给 main() 从旧文件沿用，避免把已有的罚分覆盖成空。
    league.meta.standingsError = String((sErr && sErr.message) || sErr || '未知错误');
  }
  return league;
}

/* ------------------------------------------------------------------ *
 * ESPN（欧洲五大联赛的主数据源）
 *
 * 为什么换成 ESPN：懂球帝对 GitHub Actions 的机房 IP 长期返回验证码页
 * （HTTP 200 + 腾讯滑块，内容里一行赛程都没有），403/567 也一样，
 * 反爬退避与多轮补抓都救不回来。ESPN 的公开 API 不需要 key、不限流，
 * 结构和官方一致，而且是唯一能直接给出「官方罚分（deductions）」的源。
 *
 * 分工：
 *   - 赛程（轮次 / 日期 / 对阵）以仓库已有文件为准，ESPN 不回写，
 *     因为 ESPN 不提供轮次字段，而仓库的轮次是完整的。
 *   - ESPN 只负责两件事：每场比分（含 played）与官方罚分 + 官方积分榜。
 *
 * 队名映射：ESPN 只有英文名，仓库是中文名。用 data/team-names.json 做持久
 * 词典；遇到未收录的新队（升班马）时，用「积分榜七元组签名」
 * (played, wins, draws, losses, gf, ga, points) 自动反查，唯一命中才采用。
 * ------------------------------------------------------------------ */
const TEAM_NAMES_FILE = path.join(ROOT, 'data', 'team-names.json');
const ESPN_SITE = 'https://site.api.espn.com/apis/site/v2/sports/soccer/';
const ESPN_CORE = 'https://site.api.espn.com/apis/v2/sports/soccer/';

function loadTeamNames() {
  try { return JSON.parse(fs.readFileSync(TEAM_NAMES_FILE, 'utf8')); }
  catch (e) { return {}; }
}

/** ESPN 的 ISO 时间 → 北京时间的 'YYYY-MM-DD HH:MM'（与仓库 date 字段同格式） */
function toBeijing(iso) {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/** 从积分榜 stats 数组里按 name 取值（ESPN 的字段名不是 abbreviation） */
function statsMap(entry) {
  const m = {};
  for (const s of (entry.stats || [])) m[s.name] = s.value;
  return m;
}

/** 按仓库自己的 matches 算出每队战绩，用来和 ESPN 积分榜逐项对账 */
function computeTable(league) {
  const P = league.points || { win: 3, draw: 1, loss: 0 };
  const st = new Map();
  for (const t of league.teams) {
    st.set(t.id, { id: t.id, played: 0, wins: 0, draws: 0, losses: 0, gf: 0, ga: 0, points: 0 });
  }
  for (const m of league.matches) {
    if (!m.played) continue;
    const h = st.get(m.home), a = st.get(m.away);
    if (!h || !a) continue;
    h.played++; a.played++;
    h.gf += m.homeGoals; a.gf += m.awayGoals;
    h.ga += m.awayGoals; a.ga += m.homeGoals;
    if (m.homeGoals > m.awayGoals) {
      h.wins++; a.losses++; h.points += P.win; a.points += P.loss;
    } else if (m.homeGoals === m.awayGoals) {
      h.draws++; a.draws++; h.points += P.draw; a.points += P.draw;
    } else {
      a.wins++; h.losses++; a.points += P.win; h.points += P.loss;
    }
  }
  return st;
}

const tableSig = v => [v.played, v.wins, v.draws, v.losses, v.gf, v.ga, v.points].join('|');

async function fetchEspnStandings(code) {
  const text = await request(ESPN_CORE + code + '/standings',
    { label: code + ':standings', attempts: 3, timeoutMs: 25000 });
  let json;
  try { json = JSON.parse(text); }
  catch (e) { throw new Error('积分榜不是合法 JSON（' + text.length + ' 字节）'); }
  const entries = (((json.children || [])[0] || {}).standings || {}).entries || [];
  if (!entries.length) throw new Error('积分榜为空');
  return entries.map(e => {
    const s = statsMap(e);
    return {
      en: e.team.displayName,
      rank: s.rank,
      played: s.gamesPlayed, wins: s.wins, draws: s.ties, losses: s.losses,
      gf: s.pointsFor, ga: s.pointsAgainst, gd: s.pointDifferential,
      points: s.points, deduction: s.deductions || 0
    };
  });
}

/** 按月拉 scoreboard（ESPN 只支持 dates=YYYYMM 这种月粒度返回整月，整年只回 100 场） */
async function fetchEspnEvents(code, months) {
  const events = [];
  for (const ym of months) {
    let json;
    try {
      const text = await request(ESPN_SITE + code + '/scoreboard?dates=' + ym + '&limit=500',
        { label: code + ':' + ym, attempts: 3, timeoutMs: 25000 });
      json = JSON.parse(text);
    } catch (e) {
      out('[skip ' + ym + ' ' + e.message + '] ');
      continue;
    }
    for (const ev of (json.events || [])) {
      const comp = (ev.competitions || [])[0] || {};
      const cs = comp.competitors || [];
      const h = cs.find(c => c.homeAway === 'home');
      const a = cs.find(c => c.homeAway === 'away');
      if (!h || !a) continue;
      events.push({
        bj: toBeijing(ev.date),
        finished: !!(ev.status && ev.status.type && ev.status.type.completed),
        home: h.team.displayName,
        away: a.team.displayName,
        homeGoals: h.score == null ? null : Number(h.score),
        awayGoals: a.score == null ? null : Number(a.score)
      });
    }
    await sleep(250);
  }
  return events;
}

/**
 * 用 ESPN 数据更新一个联赛。
 * @param {object} meta  LEAGUES 里的配置
 * @param {object} old   仓库已有数据（赛程以它为准）
 */
async function fetchLeagueEspn(meta, old) {
  if (!old) throw new Error('缺少历史数据文件，无法用 ESPN 补比分（ESPN 不提供轮次）');

  const league = JSON.parse(JSON.stringify(old));
  league.meta = league.meta || {};

  const espnRows = await fetchEspnStandings(meta.espn);

  /* ---- 队名映射 ---- */
  const dict = loadTeamNames()[meta.key] || {};
  // 签名反查表：新队（升班马）在词典里没有时靠它定位
  const baseline = computeTable(league);
  const sigToCn = new Map();
  for (const v of baseline.values()) {
    const s = tableSig(v);
    if (!sigToCn.has(s)) sigToCn.set(s, []);
    sigToCn.get(s).push(v.id);
  }

  const en2cn = new Map();
  const unresolved = [];
  for (const r of espnRows) {
    if (dict[r.en]) { en2cn.set(r.en, dict[r.en]); continue; }
    const cand = sigToCn.get(tableSig(r)) || [];
    if (cand.length === 1) { en2cn.set(r.en, cand[0]); continue; }
    unresolved.push(r.en + '(' + (cand.length ? '多义 ' + cand.join('/') : '无匹配') + ')');
  }
  if (unresolved.length) {
    throw new Error('队名无法对应：' + unresolved.join('、') +
      '（请把新队加进 data/team-names.json）');
  }
  const cnSet = new Set(en2cn.values());
  if (cnSet.size !== en2cn.size) throw new Error('队名映射出现重复（多个英文名指向同一队）');
  if (cnSet.size !== league.teams.length) {
    throw new Error('队数不符：ESPN ' + cnSet.size + ' 队 vs 仓库 ' + league.teams.length + ' 队');
  }

  /* ---- 比分 ---- */
  const months = [...new Set(league.matches.map(m => m.date.slice(0, 7).replace('-', '')))];
  const events = await fetchEspnEvents(meta.espn, months);

  // 仓库里每对 (主,客) 全季唯一，因此可以直接按对阵定位比赛
  const byPair = new Map();
  for (const m of league.matches) byPair.set(m.home + '\u0000' + m.away, m);

  let applied = 0, changed = 0, unknownPair = 0;
  const unknownEx = [];
  for (const e of events) {
    const home = en2cn.get(e.home), away = en2cn.get(e.away);
    if (!home || !away) continue;
    const m = byPair.get(home + '\u0000' + away);
    if (!m) { unknownPair++; if (unknownEx.length < 3) unknownEx.push(e.home + ' vs ' + e.away); continue; }
    if (!e.finished) continue;
    if (m.homeGoals !== e.homeGoals || m.awayGoals !== e.awayGoals || m.played !== true) changed++;
    m.homeGoals = e.homeGoals;
    m.awayGoals = e.awayGoals;
    m.played = true;
    if (m.live) delete m.live;
    applied++;
  }

  /* ---- 官方积分榜 + 罚分 ---- */
  const official = espnRows.slice().sort((a, b) => (a.rank || 99) - (b.rank || 99)).map(r => ({
    rank: r.rank,
    name: en2cn.get(r.en),
    played: r.played,
    wins: r.wins, draws: r.draws, losses: r.losses,
    gf: r.gf, ga: r.ga, gd: r.gd,
    points: r.points
  }));

  // 罚分：ESPN 直接给 deductions，不再需要用「按赛果算的积分 − 官方积分」反推
  const deductions = [];
  for (const t of league.teams) {
    const r = espnRows.find(x => en2cn.get(x.en) === t.id);
    if (r && r.deduction > 0) { t.deduction = r.deduction; deductions.push({ team: t.id, deduction: r.deduction }); }
    else if (t.deduction) delete t.deduction;
  }

  /* ---- 对账：用更新后的比分复算积分榜，必须与官方逐行一致 ---- */
  const after = computeTable(league);
  const mismatch = [];
  for (const r of espnRows) {
    const cn = en2cn.get(r.en);
    const v = after.get(cn);
    if (!v) { mismatch.push(cn + ' 缺失'); continue; }
    const ded = r.deduction || 0;
    const pts = v.points - ded;
    if (v.played !== r.played || v.wins !== r.wins || v.draws !== r.draws ||
      v.losses !== r.losses || v.gf !== r.gf || v.ga !== r.ga || pts !== r.points) {
      mismatch.push(cn + ' 我方(' + tableSig(v) + ') 官方(' +
        [r.played, r.wins, r.draws, r.losses, r.gf, r.ga, r.points - 0].join('|') +
        (ded ? ' 扣' + ded : '') + ')');
    }
  }
  if (mismatch.length) {
    throw new Error('比分与官方积分榜对不上（' + mismatch.length + ' 队）：' + mismatch.slice(0, 3).join('；'));
  }

  const played = league.matches.filter(m => m.played).length;
  const espnDone = events.filter(e => e.finished && en2cn.get(e.home) && en2cn.get(e.away)).length;
  if (played !== espnDone) {
    throw new Error('已赛数不符：仓库 ' + played + ' 场 vs ESPN ' + espnDone + ' 场' +
      (unknownPair ? '（' + unknownPair + ' 场对阵未匹配：' + unknownEx.join('、') + '）' : ''));
  }

  league.meta.source = 'espn:' + meta.espn;
  league.meta.url = ESPN_CORE + meta.espn + '/standings';
  league.meta.fetchedAt = new Date().toISOString();
  league.meta.officialTable = official;
  league.meta.deductions = deductions;
  delete league.meta.standingsError;
  delete league.meta.standingsStale;

  return { league, applied, changed, espnDone, unknownPair };
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */
async function main() {
  fs.mkdirSync(OUT, { recursive: true });

  const okList = [];
  const failList = [];
  const warnList = [];

  // 支持只重抓指定联赛（CI 的「Retry failed leagues」用它，避免把成功的联赛再打一遍）
  const argv = process.argv.slice(2);
  const onlyArg = (() => {
    const i = argv.indexOf('--only');
    return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
  })();
  const only = onlyArg
    ? new Set(onlyArg.split(',').map(s => s.trim()).filter(Boolean))
    : null;
  const targets = only ? LEAGUES.filter(l => only.has(l.key)) : LEAGUES.filter(l => !l.closed);
  // 赛季已结束的联赛不再每日抓：数据已定格，抓了只会白挨反爬，
  // 还可能因为附加赛「待定」对阵把常规赛积分榜污染掉。
  const closed = only ? [] : LEAGUES.filter(l => l.closed);
  if (only) outln('只重抓：' + targets.map(l => l.key).join(', ') + '\n');
  if (closed.length) {
    outln('赛季已结束，暂停抓取：' + closed.map(l => l.name + '(' + l.season + ')').join('、') + '\n');
  }

  for (const meta of targets) {
    out('  ' + meta.key.padEnd(12));
    const file = path.join(OUT, meta.key + '-' + (meta.season || 'latest') + '.json');

    try {
      // 读旧文件：ESPN 用它的赛程当底本，同时用于"防倒退"与积分榜兜底
      let old = null;
      if (fs.existsSync(file)) {
        try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { old = null; }
      }

      // 欧洲联赛走 ESPN（懂球帝已封机房 IP）；中甲/中超仍走懂球帝（赛季结束后已 closed）
      let league;
      let espnInfo = null;
      if (meta.espn) {
        espnInfo = await fetchLeagueEspn(meta, old);
        league = espnInfo.league;
      } else {
        league = await fetchLeague(meta);
      }
      const played = league.matches.filter(m => m.played).length;

      // 防倒退：如果新数据比旧数据"已赛更少"，视为异常，保留旧文件
      if (old) {
        const oldPlayed = old.matches.filter(m => m.played).length;
        if (played < oldPlayed) {
          outln('⚠ 已赛数倒退（新 ' + played + ' < 旧 ' + oldPlayed + '），保留旧文件');
          failList.push({ key: meta.key, reason: '数据倒退 ' + played + ' < ' + oldPlayed });
          continue;
        }
      }

      // 积分榜兜底：本次没抓到官方积分榜时，沿用旧文件里的罚分，
      // 绝不把 teams[].deduction / meta.deductions 覆盖成空（曾因此丢掉中超 9 队的罚分）。
      if (old && !league.meta.officialTable) {
        const om = old.meta || {};
        if ((om.officialTable || []).length) league.meta.officialTable = om.officialTable;
        if ((om.deductions || []).length) league.meta.deductions = om.deductions;
        const dedMap = new Map((league.meta.deductions || []).map(d => [d.team, d.deduction]));
        const oldTeamDed = new Map((old.teams || []).map(t => [t.id, t.deduction || 0]));
        let kept = 0;
        for (const t of league.teams) {
          const v = dedMap.get(t.id) || oldTeamDed.get(t.id) || 0;
          if (v) { t.deduction = v; kept++; } else if (t.deduction) { delete t.deduction; }
        }
        league.meta.standingsStale = true;
        warnList.push({
          key: meta.key,
          reason: '积分榜未抓到，已沿用旧值' + (kept ? '（罚分 ' + kept + ' 队）' : '') +
            '：' + (league.meta.standingsError || '未知')
        });
        outln('✓  ' + league.teams.length + ' 队  ' + played + '/' + league.matches.length +
          ' 场  ⚠ 积分榜沿用旧值');
      } else {
        if (league.meta.standingsError) delete league.meta.standingsError;
        outln('✓  ' + league.teams.length + ' 队  ' + played + '/' + league.matches.length + ' 场' +
          (espnInfo ? '  ESPN 更新 ' + espnInfo.changed + ' 场' +
            (espnInfo.espnDone !== espnInfo.applied ? '（有 ' + (espnInfo.espnDone - espnInfo.applied) + ' 场未匹配）' : '') : ''));
      }

      // 「赛季已结束」标记要保留：页面靠它显示「赛季已结束」而不是「可能不是最新」
      if (meta.closed || (old && old.meta && old.meta.seasonComplete)) {
        league.meta.seasonComplete = true;
      }

      fs.writeFileSync(file, JSON.stringify(league, null, 2), 'utf8');
      okList.push(meta.key);
      await sleep(800);   // 对上游友好
    } catch (e) {
      outln('✗  ' + e.message);
      failList.push({ key: meta.key, reason: e.message });
    }
  }

  /* ---- 汇总 ---- */
  outln('');
  outln('成功 ' + okList.length + '/' + targets.length + ' 个联赛');
  if (failList.length) {
    outln('失败 ' + failList.length + ' 个：');
    for (const f of failList) outln('  - ' + f.key + '：' + f.reason);
  }
  if (warnList.length) {
    outln('警告 ' + warnList.length + ' 个（数据仍可用）：');
    for (const w of warnList) outln('  - ' + w.key + '：' + w.reason);
  }

  // 写一份状态文件，供 CI 与页面提示。
  // 用 --only 只重抓部分联赛时，要和上一轮结果合并，不能把没重抓的联赛状态抹掉。
  const statusFile = path.join(OUT, '_status.json');
  let prev = { ok: [], failed: [], warn: [] };
  try {
    prev = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  } catch (e) { /* 没有就用空的 */ }
  const mergeList = (a, b) => {
    const m = new Map();
    for (const x of (a || [])) m.set(typeof x === 'string' ? x : x.key, x);
    for (const x of (b || [])) m.set(typeof x === 'string' ? x : x.key, x);
    return Array.from(m.values());
  };
  const retried = new Set(targets.map(l => l.key));
  const keepOk = (prev.ok || []).filter(k => !retried.has(k));
  const keepFailed = (prev.failed || []).filter(f => !retried.has(f.key));
  const keepWarn = (prev.warn || []).filter(w => !retried.has(w.key));
  const merged = {
    updatedAt: new Date().toISOString(),
    ok: keepOk.concat(okList),
    failed: mergeList(keepFailed, failList),
    warn: mergeList(keepWarn, warnList)
  };

  fs.writeFileSync(statusFile, JSON.stringify(merged, null, 2), 'utf8');

  // 只要有失败就返回非零，让 CI 显红（但已成功的联赛文件仍会被提交）
  // 积分榜没抓到走的是「沿用旧值 + 警告」，数据仍然正确，不算失败。
  if (merged.failed.length) process.exitCode = 2;
}

main();
