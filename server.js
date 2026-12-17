'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { loadConfig, saveConfig, DATA_DIR, getProfilesMeta } = require('./src/config');
const { runAutomation } = require('./src/automation');
const systemOpen = require('./src/system-open');
const archiver = require('archiver');
const { syncRunToXls } = require('./src/xls-run');
const { migrateAllXlsFiles } = require('./src/xls/naming');
const profileApi = require('./src/routes-profile');
const xlsApi = require('./src/routes-xls');

const app = express();
const PORT = Number(process.env.PORT) || 3003;
const HOST = process.env.HOST || '127.0.0.1'; // 想畀 LAN 其他機開 UI 先至改做 0.0.0.0
const NO_OPEN = process.env.NO_OPEN === '1';   // =1 時唔自動開瀏覽器 (測試用)

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* pdf.js 靜態供應 (Quick Look 縮圖用; offline 都得) */
app.use('/vendor/pdfjs', express.static(path.join(__dirname, 'node_modules', 'pdfjs-dist', 'build')));
/* pdf.js 標準 14 字型 (.pfb) + CMaps: 呢啲 PDF 用標準字型而非嵌入, 唔供應會出
   "UnknownErrorException: Ensure that the standardFontDataUrl API parameter is provided" */
app.use('/vendor/pdfjs-standard-fonts', express.static(path.join(__dirname, 'node_modules', 'pdfjs-dist', 'standard_fonts')));
app.use('/vendor/pdfjs-cmaps', express.static(path.join(__dirname, 'node_modules', 'pdfjs-dist', 'cmaps')));

/* 個人 profile + XLS 同步 API (抽咗出嚟做 router, 避免 server.js 繼續肥大) */
app.use('/api', profileApi);
app.use('/api', xlsApi);

/* ---------------- helpers ---------------- */

function currentSaveDir() {
  const cfg = loadConfig();
  return cfg.saveDir && cfg.saveDir.trim() ? cfg.saveDir : path.join(os.homedir(), 'Downloads');
}

/** Viewer 係咪同 server 同一部機 (決定「喺 OS 開」動作可用性)
 *  注意: 經 Cloudflare Tunnel / 反向代理入嚟嘅請求, remoteAddress 都會係 127.0.0.1,
 *  所以要睇 proxy headers + Host, 唔可以單靠 socket IP。 */
function viewerIsLocal(req) {
  const h = req.headers || {};
  if (h['cf-connecting-ip'] || h['cf-ray'] || h['x-forwarded-for'] || h['x-real-ip'] || h['forwarded']) return false;
  const host = String(h.host || '').toLowerCase().replace(/:\d+$/, '');
  if (host && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) return false;
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/** 防目錄穿越: 淨係接受純檔名, 而且解析後必須仍然喺 saveDir 內 */
function safeFilePath(name) {
  const base = path.resolve(currentSaveDir());
  const clean = path.basename(String(name || '').trim());
  if (!clean || clean === '.' || clean === '..') return null;
  const full = path.resolve(base, clean);
  const rel = path.relative(base, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

/** 非本機 viewer 一律禁止「喺 OS 開」動作 */
function isLocalViewer(req, res) {
  if (viewerIsLocal(req)) return true;
  res.status(403).json({ ok: false, error: '此動作只喺主機本機可用 (檔案喺 server 嗰部機)' });
  return false;
}

/* ---------------- 狀態 ---------------- */
let running = false;
let stopRequested = false;
let currentRun = null; // { id, startedAt, status, logs: [], result }
const sseClients = new Set();

/* ---------- 定時自動重查 ---------- */
let autoTimer = null;           // setTimeout handle
let autoNextAt = 0;             // 下次自動執行嘅 timestamp (ms)
let autoRunSeq = 0;             // 自動重查次數 (log 用)
let lastAutoAirline = null;     // 最後用嘅 airline, 自動重查沿用
let autoPauseNotified = false;  // 已就「全部已下載 → 暫停」出過 log (避免重複)
let passwordHold = false;        // 密碼被拒 → 暫停自動重查, 直至用戶儲存新密碼
let passwordHoldNotified = false;

function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const res of sseClients) {
    try {
      res.write(`data: ${s}\n\n`);
    } catch {}
  }
}

/* ---------- 定時自動重查: 排程 / 廣播 ---------- */

/** MAWB 清單非空, 而且全部已 tick (skip) → 冇嘢可以自動下載, 自動重查應暫停
 *  注意: 清空清單 (length 0) 唔算全部完成 → 空清單 = 下載全部新 P/B, 自動重查照跑先有用 */
function mawbAllDone() {
  const cfg = loadConfig();
  const list = (Array.isArray(cfg.mawbList) ? cfg.mawbList : []).filter(
    (m) => m && String((m && m.value) || '').trim()
  );
  return list.length > 0 && list.every((m) => !!m.skip);
}

function currentAutoState() {
  const cfg = loadConfig();
  const minutes = Math.max(0, Math.floor(Number(cfg.autoCheckMinutes) || 0));
  const paused = minutes > 0 && (mawbAllDone() || passwordHold);
  return {
    enabled: minutes > 0,
    minutes,
    nextAt: minutes > 0 && !paused && autoNextAt > 0 ? autoNextAt : 0,
    pausedAllTicked: minutes > 0 && mawbAllDone(),
    pausedPassword: passwordHold,
  };
}

function broadcastAuto() {
  broadcast({ type: 'auto-status', ...currentAutoState() });
}

function clearAutoTimer() {
  if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
}

function scheduleAutoCheck() {
  clearAutoTimer();
  autoNextAt = 0;
  const cfg = loadConfig();
  const minutes = Math.max(0, Math.floor(Number(cfg.autoCheckMinutes) || 0));
  const paused = minutes > 0 && (mawbAllDone() || passwordHold);
  if (passwordHold && minutes > 0 && !passwordHoldNotified) {
    passwordHoldNotified = true;
    broadcast({
      type: 'log',
      ts: new Date().toISOString(),
      level: 'warn',
      text: '⏸ 自動重查暫停: HACTL 密碼不正確。更新密碼並儲存後先會再排程',
    });
  }
  if (!passwordHold) passwordHoldNotified = false;
  if (paused && !passwordHold && !autoPauseNotified) {
    autoPauseNotified = true;
    broadcast({
      type: 'log',
      ts: new Date().toISOString(),
      level: 'info',
      text: '⏸ 自動重查暫停: MAWB 清單已全部標記已下載 (取消任何 tick / 加新 MAWB / 清空清單, 再按開始下載或儲存設定就會自動重啟)',
    });
  }
  if (!paused) autoPauseNotified = false;
  if (minutes > 0 && !paused) {
    autoNextAt = Date.now() + minutes * 60 * 1000;
    autoTimer = setTimeout(() => { autoTimer = null; onAutoCheck(); }, minutes * 60 * 1000);
    if (autoTimer.unref) autoTimer.unref(); // 唔阻斷正常關 server
  }
  broadcastAuto();
}

function onAutoCheck() {
  autoTimer = null;
  const cfg = loadConfig();
  const minutes = Math.max(0, Math.floor(Number(cfg.autoCheckMinutes) || 0));
  if (minutes <= 0) { scheduleAutoCheck(); return; }
  if (passwordHold) { scheduleAutoCheck(); return; }
  if (mawbAllDone()) {
    // 等待期間用戶可能經 UI 改到全部 tick 晒 (config 已更新) → 唔執行, 直接暫停
    scheduleAutoCheck();
    return;
  }
  if (running) {
    // 而家執行緊 → 5 秒後再睇, 唔重疊執行
    autoNextAt = Date.now() + 5000;
    autoTimer = setTimeout(onAutoCheck, 5000);
    if (autoTimer.unref) autoTimer.unref();
    broadcastAuto();
    return;
  }
  autoRunSeq++;
  broadcast({ type: 'log', ts: new Date().toISOString(), level: 'info', text: `⏱ 自動重查 #${autoRunSeq} (每 ${minutes} 分鐘): 開始, 查詢今日新出現嘅 RCL` });
  executeRun(null, null, lastAutoAirline || cfg.airline || null, 'auto');
}

/* ---------------- API ---------------- */

app.get('/api/status', (req, res) => {
  res.json({
    running,
    stopRequested,
    auto: currentAutoState(),
    currentRun: currentRun
      ? {
          id: currentRun.id,
          startedAt: currentRun.startedAt,
          status: currentRun.status,
          logs: currentRun.logs.slice(-80),
          result: currentRun.result || null,
        }
      : null,
  });
});

app.get('/api/config', (req, res) => {
  const cfg = loadConfig();
  res.json({
    baseUrl: cfg.baseUrl,
    username: cfg.username,
    hasPassword: !!cfg.password,
    airline: cfg.airline,
    acceptDate: cfg.acceptDate,
    acceptDateTo: cfg.acceptDateTo,
    saveDir: cfg.saveDir,
    defaultDir: path.join(os.homedir(), 'Downloads'),
    autoCheckMinutes: Math.max(0, Math.floor(Number(cfg.autoCheckMinutes) || 0)),
    headless: !!cfg.headless,
    profileName: cfg.profileName,
    browserChannel: cfg.browserChannel,
    maxRclRows: cfg.maxRclRows,
    mawbList: cfg.mawbList,
    activeProfile: cfg.activeProfile || 'hin',
    profiles: getProfilesMeta().map((p) => ({ id: p.id, name: p.name })),
    xlsSync: cfg.xlsSync || null,
  });
});

app.post('/api/config', (req, res) => {
  const body = req.body || {};
  const cur = loadConfig();
  const patch = {};
  for (const k of ['baseUrl', 'username', 'airline', 'acceptDate', 'acceptDateTo', 'saveDir', 'headless', 'browserChannel', 'maxRclRows', 'profileName', 'mawbList', 'xlsSync']) {
    if (body[k] !== undefined) patch[k] = body[k];
  }
  if (body.autoCheckMinutes !== undefined) {
    patch.autoCheckMinutes = Math.max(0, Math.floor(Number(body.autoCheckMinutes) || 0));
  }
  if (typeof body.password === 'string' && body.password !== '') {
    patch.password = body.password;
    passwordHold = false; // 用戶已更新密碼, 自動重查可以再排
  }
  const next = saveConfig(patch);
  scheduleAutoCheck(); // 改咗間隔/開關 → 立即重新排程 (0 = 停用)
  res.json({ ok: true, hasPassword: !!next.password });
});

app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(`data: ${JSON.stringify({ type: 'hello', running, hasCurrent: !!currentRun, auto: currentAutoState() })}\n\n`);
  res.write(`data: ${JSON.stringify({ type: 'auto-status', ...currentAutoState() })}\n\n`);
  if (currentRun) {
    for (const l of currentRun.logs.slice(-200)) {
      res.write(`data: ${JSON.stringify(l)}\n\n`);
    }
  }
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

app.post('/api/run', (req, res) => {
  if (running) {
    res.status(409).json({ ok: false, error: '已有執行中的任務, 請稍候' });
    return;
  }
  const body = req.body || {};
  executeRun(body.acceptDate || null, typeof body.airline === 'string' ? body.airline : null, body.acceptDateTo || null);
  res.json({ ok: true });
});

app.post('/api/stop', (req, res) => {
  if (running) stopRequested = true;
  res.json({ ok: true });
});

/* ---------------- 已下載檔案: 列表 / 預覽 / 下載 / 系統開啟 ---------------- */

app.get('/api/downloads', (req, res) => {
  const dir = currentSaveDir();
  let files = [];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => / RCL\.pdf$/i.test(f))
      .map((f) => {
        const st = fs.statSync(path.join(dir, f));
        return { name: f, size: st.size, mtime: st.mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    /* folder not readable yet */
  }
  res.json({
    dir,
    defaultDir: path.join(os.homedir(), 'Downloads'),
    platform: process.platform,
    hostname: os.hostname(),
    viewerIsLocal: viewerIsLocal(req),
    files,
  });
});

/** 頁內預覽 (inline) 或下載 (dl=1)。sendFile 支援 Range, PDF viewer 可以正常翻頁。 */
app.get('/api/file', (req, res) => {
  const full = safeFilePath(req.query.name);
  if (!full || !fs.existsSync(full)) {
    res.status(404).json({ ok: false, error: '搵唔到檔案' });
    return;
  }
  const dl = req.query.dl === '1';
  if (dl) res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', (dl ? 'attachment' : 'inline') + '; filename="' + path.basename(full) + '"');
  res.sendFile(full, (err) => {
    if (err && !res.headersSent) res.status(500).json({ ok: false, error: '讀取檔案失敗' });
  });
});

/** 批次 ZIP 下載 (任何電腦經網站都下載到 server 上嘅 RCL PDF)
 *  ?names=a&names=b (只揀指定檔) ; 唔畀 names = 全部 RCL PDF */
app.get('/api/download-zip', (req, res) => {
  const dir = currentSaveDir();
  const raw = req.query.names;
  let wanted = [];
  if (Array.isArray(raw)) wanted = raw.flatMap((s) => String(s).split(','));
  else if (typeof raw === 'string' && raw.trim()) wanted = raw.split(',');
  wanted = [...new Set(wanted.map((s) => s.trim()).filter(Boolean))];

  let list = [];
  if (wanted.length) {
    list = wanted
      .map(safeFilePath)
      .filter((p) => p && fs.existsSync(p) && / RCL\.pdf$/i.test(path.basename(p)));
  } else {
    try {
      list = fs
        .readdirSync(dir)
        .filter((f) => / RCL\.pdf$/i.test(f))
        .map((f) => path.join(dir, f))
        .filter((p) => fs.existsSync(p));
    } catch {
      list = [];
    }
  }
  if (!list.length) {
    res.status(404).json({ ok: false, error: '冇可下載嘅檔案' });
    return;
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="RCL-${stamp}.zip"`);
  res.setHeader('Cache-Control', 'no-store');
  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('warning', (err) => {
    if (err && err.code !== 'ENOENT') console.error('[zip] warning:', err.message);
  });
  archive.on('error', (err) => {
    console.error('[zip] error:', err.message);
    if (!res.headersSent) res.status(500).json({ ok: false, error: '打包 ZIP 失敗: ' + err.message });
    else res.end();
  });
  archive.pipe(res);
  for (const full of list) archive.file(full, { name: path.basename(full) });
  archive.finalize();
});

/* 以下三個「系統開啟」動作: 檔案喺 server 嗰部機, 所以淨係畀本機 viewer 用 */
app.post('/api/open-folder', async (req, res) => {
  if (!isLocalViewer(req, res)) return;
  const r = await systemOpen.openFolder(currentSaveDir());
  res.json(r);
});

app.post('/api/reveal-file', async (req, res) => {
  if (!isLocalViewer(req, res)) return;
  const full = safeFilePath(req.body && req.body.name);
  if (!full || !fs.existsSync(full)) {
    res.status(404).json({ ok: false, error: '搵唔到檔案' });
    return;
  }
  const r = await systemOpen.revealFile(full);
  res.json(r);
});

app.post('/api/open-file', async (req, res) => {
  if (!isLocalViewer(req, res)) return;
  const full = safeFilePath(req.body && req.body.name);
  if (!full || !fs.existsSync(full)) {
    res.status(404).json({ ok: false, error: '搵唔到檔案' });
    return;
  }
  const r = await systemOpen.openFile(full);
  res.json(r);
});

/* ---------------- 資料管理 (下載記錄 + 截圖) ---------------- */

const RECORDS_FILE = path.join(DATA_DIR, 'downloaded.json');
const SHOTS_DIR = path.join(__dirname, 'screenshots');

function readRecords() {
  try {
    return JSON.parse(fs.readFileSync(RECORDS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeRecords(map) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(RECORDS_FILE, JSON.stringify(map, null, 2), 'utf8');
}

function listShotRuns() {
  const out = [];
  let totalFiles = 0;
  let totalSize = 0;
  let names = [];
  try {
    names = fs.readdirSync(SHOTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return { runs: out, totalFiles, totalSize };
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const dir = path.join(SHOTS_DIR, name);
    let files = 0;
    let size = 0;
    try {
      const list = fs.readdirSync(dir);
      files = list.length;
      for (const f of list) {
        try {
          size += fs.statSync(path.join(dir, f)).size;
        } catch {}
      }
    } catch {
      continue;
    }
    out.push({
      id: name,
      date: new Date(Number(name)).toISOString(),
      files,
      size,
    });
    totalFiles += files;
    totalSize += size;
  }
  out.sort((a, b) => Number(b.id) - Number(a.id));
  return { runs: out, totalFiles, totalSize };
}

/** 揀出要刪嘅 run 資料夾 (ids / olderThanDays / all); 正在執行嗰個 run 會自動排除 */
function pickShotRunsToDelete(body) {
  const all = listShotRuns().runs;
  const currentId = running && currentRun ? String(currentRun.id) : null;
  const now = Date.now();
  const chosen = new Set();

  const tryAdd = (r) => {
    if (r.id === currentId) return false; // 唔好刪正在跑緊嗰個
    chosen.add(r.id);
    return true;
  };

  if (Array.isArray(body.ids)) {
    for (const id of body.ids) {
      const s = String(id || '').trim();
      if (!/^\d+$/.test(s)) continue;
      const r = all.find((x) => x.id === s);
      if (r) tryAdd(r);
    }
  } else if (body.all) {
    for (const r of all) tryAdd(r);
  } else if (Number(body.olderThanDays) > 0) {
    const cutoff = now - Number(body.olderThanDays) * 86400000;
    for (const r of all) if (Number(r.id) < cutoff) tryAdd(r);
  }
  return Array.from(chosen);
}

app.get('/api/records', (req, res) => {
  const map = readRecords();
  const items = Object.keys(map)
    .map((mawb) => ({ mawb, at: map[mawb] }))
    .sort((a, b) => new Date(b.at) - new Date(a.at));
  res.json({ ok: true, file: RECORDS_FILE, count: items.length, items });
});

app.post('/api/records/delete', (req, res) => {
  if (!isLocalViewer(req, res)) return;
  const body = req.body || {};
  const targets = (Array.isArray(body.mawb) ? body.mawb : [body.mawb])
    .map((m) => String(m || '').trim())
    .filter(Boolean);
  const map = readRecords();
  const removed = [];
  for (const t of targets) {
    if (Object.prototype.hasOwnProperty.call(map, t)) {
      delete map[t];
      removed.push(t);
    }
  }
  if (removed.length) writeRecords(map);
  res.json({ ok: true, removed, remaining: Object.keys(map).length });
});

app.post('/api/records/clear', (req, res) => {
  if (!isLocalViewer(req, res)) return;
  const body = req.body || {};
  const map = readRecords();
  let removed = Object.keys(map);
  const days = Math.max(0, Number(body.olderThanDays) || 0);
  if (days > 0) {
    const cutoff = Date.now() - days * 86400000;
    removed = removed.filter((m) => new Date(map[m]).getTime() < cutoff);
    for (const m of removed) delete map[m];
  } else {
    for (const m of removed) delete map[m];
  }
  if (removed.length) writeRecords(map);
  res.json({ ok: true, removed, remaining: Object.keys(map).length });
});

app.get('/api/screenshots', (req, res) => {
  const { runs, totalFiles, totalSize } = listShotRuns();
  res.json({ ok: true, dir: SHOTS_DIR, count: runs.length, totalFiles, totalSize, runs });
});

app.post('/api/screenshots/delete', (req, res) => {
  if (!isLocalViewer(req, res)) return;
  const chosen = pickShotRunsToDelete(req.body || {});
  const removed = [];
  for (const id of chosen) {
    const dir = path.join(SHOTS_DIR, id);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(id);
    } catch {}
  }
  res.json({ ok: true, removed, remaining: listShotRuns().runs.length });
});

app.post('/api/screenshots/open', async (req, res) => {
  if (!isLocalViewer(req, res)) return;
  const id = String((req.body && req.body.id) || '').trim();
  if (!/^\d+$/.test(id)) {
    res.status(400).json({ ok: false, error: '錯嘅 run id' });
    return;
  }
  const dir = path.join(SHOTS_DIR, id);
  if (!fs.existsSync(dir)) {
    res.status(404).json({ ok: false, error: '搵唔到呢個截圖資料夾' });
    return;
  }
  const r = await systemOpen.openFolder(dir);
  res.json(r);
});


/* ---------------- 執行任務 ---------------- */

async function executeRun(acceptDateOverride, airlineOverride, acceptDateToOverride, source) {
  const cfg = loadConfig();
  if (acceptDateOverride) cfg.acceptDate = acceptDateOverride;
  if (acceptDateToOverride) cfg.acceptDateTo = acceptDateToOverride;
  if (airlineOverride !== null && airlineOverride !== undefined) cfg.airline = airlineOverride;
  lastAutoAirline = cfg.airline || null; // 自動重查沿用呢個 airline

  const run = {
    id: String(Date.now()),
    startedAt: new Date().toISOString(),
    status: 'running',
    logs: [],
    source: source || 'manual',
    result: null,
  };
  running = true;
  currentRun = run;
  stopRequested = false;
  broadcast({ type: 'run-start', run: { id: run.id, startedAt: run.startedAt, source: run.source } });

  // executeRun 共用 logger: runAutomation hooks 同之後嘅 XLS 同步都用佢 (寫入 run.logs + SSE 廣播)
  const log = (text, level = 'info') => {
    const entry = { type: 'log', ts: new Date().toISOString(), level, text: String(text) };
    run.logs.push(entry);
    broadcast(entry);
  };

  const result = await runAutomation(cfg, {
    log,
    screenshot: async (page, name) => {
      try {
        const dir = path.join(__dirname, 'screenshots', String(run.id));
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${name}.png`);
        await page.screenshot({ path: file });
        const entry = { type: 'log', ts: new Date().toISOString(), level: 'info', text: `📷 截圖: ${file}` };
        run.logs.push(entry);
        broadcast(entry);
        return file;
      } catch {
        return null;
      }
    },
    shouldStop: () => stopRequested,
    onDownloaded: (mawb) => {
      // 即時通知 UI: 呢個 MAWB 已成功下載 → tick 返 checkbox
      broadcast({ type: 'mawb-tick', mawb });
    },
  });

  run.status = 'done';
  run.finishedAt = new Date().toISOString();
  run.result = result;

  // 自動 tick 成功下載嘅 MAWB (只限用戶清單內嘅; 'downloaded' = 今次成功下載)
  if (result.mawbStatus && Array.isArray(cfg.mawbList)) {
    const normKey = (s) => (s || '').replace(/\D/g, '');
    let changed = false;
    cfg.mawbList = cfg.mawbList.map((m) => {
      if (m && !m.skip && result.mawbStatus[normKey(m.value)] === 'downloaded') {
        changed = true;
        return { ...m, skip: true };
      }
      return m;
    });
    if (changed) saveConfig({ mawbList: cfg.mawbList });
  }

  /* XLS 同步 (劉鏘鏘: DL RCL 後自動更新 HC HIN LISTING) */
  if (cfg.xlsSync && cfg.xlsSync.enabled) {
    log('── 開始 XLS 同步 ──');
    try {
      const xout = await syncRunToXls(cfg, result, log);
      broadcast({
        type: 'xls-summary',
        out: {
          ok: !!xout.ok,
          error: xout.error || null,
          issues: (xout.issues || []).slice(0, 200),
          rowsUpdated: xout.rowsUpdated || 0,
          rowsInserted: xout.rowsInserted || 0,
          skippedNoRecords: !!xout.skippedNoRecords,
          unchanged: !!xout.unchanged,
        },
      });
    } catch (e) {
      log('XLS 同步出錯: ' + e.message, 'error');
    }
  }

  running = false;
  if (result && result.passwordRejected) passwordHold = true;
  broadcast({ type: 'run-end', run: { id: run.id, status: 'done', result }, mawbList: cfg.mawbList });
  scheduleAutoCheck(); // 完成後自動排下一次 (密碼被拒則暫停, 直至儲存新密碼)
}

/* ---------------- 啟動 ---------------- */

const server = app.listen(PORT, HOST, () => {
  console.log('==================================================');
  console.log('  HACTL RCL 自動下載工具');
  console.log(`  請用瀏覽器開啟: http://localhost:${PORT}`);
  if (HOST !== '127.0.0.1') console.log(`  LAN 存取: http://${HOST}:${PORT} (請自行考慮安全性)`);
  console.log('==================================================');
  try {
    const renamed = migrateAllXlsFiles();
    for (const r of renamed) {
      console.log(`  XLS 檔名已加時間前綴: ${require('path').basename(r.from)} → ${require('path').basename(r.to)}`);
    }
  } catch {}
  scheduleAutoCheck(); // 起動時由設定檔恢復自動重查排程
  if (!NO_OPEN) {
    systemOpen.openUrl(`http://localhost:${PORT}`).catch(() => {});
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[ERROR] 端口 ${PORT} 已被其他程式佔用。`);
    console.error(`        可改用其他端口: 先設定環境變數 PORT=3004 再執行 node server.js`);
  } else {
    console.error('[ERROR]', e);
  }
  process.exit(1);
});
