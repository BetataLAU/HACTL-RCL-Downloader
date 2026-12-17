'use strict';

/**
 * XLS 伺服器檔名: 統一加 YYYYMMDD-TTTT 前綴 (本地時間, 例: 20261218-0114 HC HIN LISTING.xlsx)
 * - 上傳: 用當刻時間做前綴
 * - 同步寫入後: 改名做當刻時間 (代表最後更新時間)
 * - 舊版 Date.now() 前綴 (例 1797139440820-HC HIN LISTING.xlsx): 遷移時用返該 timestamp 格式
 */

const fs = require('fs');
const path = require('path');

const STAMP_RE = /^(\d{8})-(\d{4})\b/;
const LEGACY_RE = /^(\d{10,})-/;

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 格式 YYYYMMDD-TTTT (本地時間) */
function xlsStamp(when) {
  const d = when instanceof Date ? when : when !== undefined ? new Date(when) : new Date();
  if (Number.isNaN(d.getTime())) return xlsStamp(new Date());
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}`
  );
}

function hasXlsStamp(name) {
  return STAMP_RE.test(path.basename(String(name || '')));
}

/** 去掉舊 Date.now() 前綴或新 YYYYMMDD-TTTT 前綴, 淨返原本檔名 */
function stripXlsPrefix(name) {
  const base0 = path.basename(String(name || ''));
  let base = base0;
  const legacy = base.match(LEGACY_RE);
  if (legacy) base = base.slice(legacy[0].length);
  const stamped = base.match(/^\d{8}-\d{4}[ _-]*/);
  if (stamped) base = base.slice(stamped[0].length);
  return base || base0;
}

/** 加/換 YYYYMMDD-TTTT 前綴 */
function stampedXlsName(name, when) {
  return `${xlsStamp(when)} ${stripXlsPrefix(name)}`;
}

function stampedXlsPath(file, when) {
  return path.join(path.dirname(file), stampedXlsName(path.basename(file), when));
}

/** 決定遷移用時間: 舊 Date.now() 前綴 > 檔案 mtime > 現在 */
function fileWhen(file) {
  const base = path.basename(String(file || ''));
  const m = base.match(LEGACY_RE);
  if (m) {
    const t = Number(m[1]);
    if (Number.isFinite(t) && t > 0) return new Date(t);
  }
  try {
    return fs.statSync(file).mtime;
  } catch {
    return new Date();
  }
}

/**
 * 將檔案改名做 YYYYMMDD-TTTT 前綴 (同資料夾)。
 * 回傳新路徑; 唔需要改 / 目標已存在 / 失敗 = 回傳原路徑。
 */
function restampXlsFile(file, when) {
  if (!file || !fs.existsSync(file)) return file;
  const target = stampedXlsPath(file, when || fileWhen(file));
  if (path.resolve(target) === path.resolve(file)) return file;
  if (fs.existsSync(target)) return file;
  try {
    fs.renameSync(file, target);
    return target;
  } catch {
    return file;
  }
}

/** 舊檔名冇 YYYYMMDD-TTTT 前綴先遷移一次 */
function migrateXlsFile(file) {
  if (!file || !fs.existsSync(file) || hasXlsStamp(file)) return file;
  return restampXlsFile(file);
}

/** Server 啟動時: 掃描所有 profile 設定, 將舊檔名遷移做 YYYYMMDD-TTTT 前綴 */
function migrateAllXlsFiles() {
  const changed = [];
  // 避免頂層循環依賴: 需要時才 require config
  const { DATA_DIR, loadConfig, saveConfig } = require('../config');
  const profilesDir = path.join(DATA_DIR, 'profiles');

  try {
    for (const f of fs.readdirSync(profilesDir)) {
      if (!f.endsWith('.json')) continue;
      const p = path.join(profilesDir, f);
      let obj;
      try {
        obj = JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch {
        continue;
      }
      const file = obj && obj.xlsSync && obj.xlsSync.file;
      if (!file || !fs.existsSync(file) || hasXlsStamp(file)) continue;
      const next = migrateXlsFile(file);
      if (next !== file) {
        obj.xlsSync.file = next;
        fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
        changed.push({ from: file, to: next });
      }
    }
  } catch {
    /* profiles 資料夾未存在 */
  }

  try {
    const cfg = loadConfig();
    const file = cfg.xlsSync && cfg.xlsSync.file;
    if (file && fs.existsSync(file) && !hasXlsStamp(file)) {
      const next = migrateXlsFile(file);
      if (next !== file) {
        saveConfig({ xlsSync: { ...cfg.xlsSync, file: next } });
        changed.push({ from: file, to: next });
      }
    }
  } catch {
    /* ignore */
  }

  return changed;
}

module.exports = {
  xlsStamp,
  hasXlsStamp,
  stripXlsPrefix,
  stampedXlsName,
  stampedXlsPath,
  fileWhen,
  restampXlsFile,
  migrateXlsFile,
  migrateAllXlsFiles,
};
