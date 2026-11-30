// Памет („brain“) на самообучаващата се невронна мрежа (HERMES, модел 12).
// Една JSON база на (символ, интервал) в папка brain/nn/ — проследява се от git.
// Ако BRAIN_GIT=1, след запис сървърът сам прави commit (и push, ако BRAIN_GIT_PUSH=1) със забавяне.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const DIR = process.env.BRAIN_DIR || path.join(__dirname, 'brain', 'nn');
const MAX_BYTES = 3 * 1024 * 1024;

function fileFor(symbol, interval) {
  const s = String(symbol || '').toUpperCase().replace(/[^A-Z0-9._-]/g, '');
  const i = String(interval || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!s || !i) return null;
  return path.join(DIR, s + '_' + i + '.json');
}

function load(symbol, interval) {
  const f = fileFor(symbol, interval);
  if (!f) throw new Error('Невалиден символ/интервал');
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; }
}

let gitTimer = null;
function scheduleGit(msg) {
  if (process.env.BRAIN_GIT !== '1') return;
  clearTimeout(gitTimer);
  gitTimer = setTimeout(() => {
    const run = (args, cb) => execFile('git', args, { cwd: __dirname, timeout: 60000 }, (err, so, se) => { if (err) console.log('[brain] git ' + args[0] + ': ' + (se || err.message).toString().trim()); cb && cb(!err); });
    run(['add', '--', 'brain'], (ok) => {
      if (!ok) return;
      run(['commit', '-m', msg || 'Памет на невронната мрежа', '--', 'brain'], (ok2) => {
        if (ok2 && process.env.BRAIN_GIT_PUSH === '1') run(['push']);
      });
    });
  }, 30000);
}

function save(symbol, interval, brain) {
  const f = fileFor(symbol, interval);
  if (!f) throw new Error('Невалиден символ/интервал');
  if (!brain || typeof brain !== 'object' || !Array.isArray(brain.snapshots)) throw new Error('Невалидна памет');
  brain.symbol = String(symbol).toUpperCase(); brain.interval = String(interval);
  brain.updatedAt = new Date().toISOString();
  const txt = JSON.stringify(brain);
  if (txt.length > MAX_BYTES) throw new Error('Паметта е твърде голяма');
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(f + '.tmp', txt);
  fs.renameSync(f + '.tmp', f);
  scheduleGit('Памет на невронната мрежа: ' + brain.symbol + ' ' + brain.interval + ' (поколение ' + (brain.gen || 0) + ')');
  return { bytes: txt.length, file: path.relative(__dirname, f) };
}

module.exports = { load, save, DIR };
