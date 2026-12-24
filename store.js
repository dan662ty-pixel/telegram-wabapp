// Хранение данных в Supabase.
// Режим shards (таблица app_shards): каждая заявка, чат, платёж и т.д. — отдельная запись. Сохраняются только изменённые записи,
//   одним запросом (он атомарный: либо записалось всё, либо ничего). Раз в сутки делается копия, хранятся последние 14.
// Аренда (lease): писать в базу может только одна копия сервера. При обновлении на Render новая копия ждёт, пока старая отпустит базу,
//   поэтому данные больше не затираются.
// Режим legacy: прежняя одна запись app_state (если таблицы app_shards ещё нет). Режим memory: без Supabase (только для проверки).
const crypto = require('crypto');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CORE = ['bal', 'seen', 'names', 'workers', 'locs', 'favs', 'settings', 'blocked', 'events', 'payout', 'payouts', 'revenue'];

function split(db) { // состояние -> набор записей
  const m = new Map();
  m.set('core', Object.fromEntries(CORE.map(k => [k, db[k]])));
  db.orders.forEach(o => m.set('order:' + o.id, o));
  db.payments.forEach(p => m.set('pay:' + p.id, p));
  Object.keys(db.chat).forEach(u => m.set('chat:' + u, db.chat[u]));
  const e = {}; db.earn.forEach(x => (e[x.id] = e[x.id] || []).push(x)); Object.keys(e).forEach(u => m.set('earn:' + u, e[u]));
  const l = {}; db.ledger.forEach(x => { const k = new Date(x.t).toISOString().slice(0, 7); (l[k] = l[k] || []).push(x); }); Object.keys(l).forEach(k => m.set('ledger:' + k, l[k]));
  m.set('notes', db.notes);
  return m;
}
function merge(rows) { // записи -> состояние
  const out = { orders: [], payments: [], chat: {}, earn: [], ledger: [], notes: [] };
  for (const { key: k, data } of rows) {
    const i = k.indexOf(':'), t = i < 0 ? k : k.slice(0, i), id = i < 0 ? '' : k.slice(i + 1);
    if (t === 'core') Object.assign(out, data); else if (t === 'order') out.orders.push(data); else if (t === 'pay') out.payments.push(data);
    else if (t === 'chat') out.chat[id] = data; else if (t === 'earn') out.earn.push(...data); else if (t === 'ledger') out.ledger.push(...data); else if (t === 'notes') out.notes = data;
  }
  out.orders.sort((a, b) => a.id - b.id); out.earn.sort((a, b) => a.t - b.t); out.ledger.sort((a, b) => a.t - b.t); out.payments.sort((a, b) => a.t - b.t);
  return out;
}

module.exports = function ({ url, key, db }) {
  const ME = crypto.randomBytes(6).toString('hex'), TTL = Number(process.env.LEASE_TTL_MS || 20000);
  let mode = url ? '' : 'memory', last = new Map(), queue = Promise.resolve(), okAt = Date.now(), timer = null, backupDay = '', leased = false;

  async function rest(table, method, qs = '', body, prefer) {
    const r = await fetch(`${url}/rest/v1/${table}${qs}`, { method, headers: { apikey: key, Authorization: 'Bearer ' + key, 'content-type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    const text = await r.text(); let j = null; try { j = text ? JSON.parse(text) : null; } catch (e) { /* не JSON */ }
    if (!r.ok) { const e = new Error(`Supabase ${r.status}: ${text.slice(0, 200)}`); e.status = r.status; e.body = j; throw e; }
    return j;
  }

  async function detect() { // какой режим доступен
    if (mode) return mode;
    try { await rest('app_shards', 'GET', '?select=key&limit=1'); mode = 'shards'; }
    catch (e) { if (e.status === 404 || (e.body && ['PGRST205', '42P01'].includes(e.body.code))) { mode = 'legacy'; console.warn('Таблицы app_shards нет: работаю в прежнем режиме (одна запись). Выполните SQL из README, чтобы включить отдельные записи.'); } else throw e; }
    return mode;
  }

  async function acquire() { // ждём, пока предыдущая копия сервера отпустит базу
    if (mode !== 'shards' || process.env.LEASE === 'off') return;
    await rest('app_shards', 'POST', '?on_conflict=key', [{ key: '~lease', data: { owner: '', exp: '1970-01-01T00:00:00.000Z' } }], 'resolution=ignore-duplicates');
    for (let waited = false; ;) {
      const r = await rest('app_shards', 'PATCH', `?key=eq.~lease&data->>exp=lt.${encodeURIComponent(new Date().toISOString())}`, { data: { owner: ME, exp: new Date(Date.now() + TTL).toISOString() } }, 'return=representation');
      if (Array.isArray(r) && r.length) break;
      if (!waited) { waited = true; console.log('Ждём, пока предыдущая копия сервера отпустит базу…'); }
      await sleep(Math.min(2000, TTL / 4));
    }
    leased = true; okAt = Date.now(); timer = setInterval(renew, TTL / 4); timer.unref();
  }
  async function renew() {
    try {
      const r = await rest('app_shards', 'PATCH', `?key=eq.~lease&data->>owner=eq.${ME}`, { data: { owner: ME, exp: new Date(Date.now() + TTL).toISOString() } }, 'return=representation');
      if (Array.isArray(r) && r.length) { okAt = Date.now(); return; }
      console.error('Аренда базы потеряна — останавливаемся, чтобы не затереть чужие данные'); process.exit(1);
    } catch (e) { console.error('lease:', e.message); if (Date.now() - okAt > TTL * 0.8) { console.error('Нет связи с базой дольше срока аренды — останавливаемся'); process.exit(1); } }
  }
  async function release() {
    if (timer) clearInterval(timer);
    if (!leased) return; leased = false;
    try { await rest('app_shards', 'PATCH', `?key=eq.~lease&data->>owner=eq.${ME}`, { data: { owner: '', exp: '1970-01-01T00:00:00.000Z' } }); } catch (e) { /* аренда всё равно истечёт сама */ }
  }

  async function load() {
    if (mode === 'memory') return;
    if (mode === 'legacy') { const j = await rest('app_state', 'GET', '?id=eq.1&select=data'); if (j && j[0]) Object.assign(db, j[0].data); return; }
    const rows = [];
    for (let off = 0; ; off += 1000) { const part = await rest('app_shards', 'GET', `?select=key,data&key=not.like.${encodeURIComponent('~*')}&order=key&limit=1000&offset=${off}`); rows.push(...part); if (part.length < 1000) break; }
    if (!rows.length) { // первый запуск: переносим данные из прежней одной записи, если она есть
      try { const j = await rest('app_state', 'GET', '?id=eq.1&select=data'); if (j && j[0]) { Object.assign(db, j[0].data); console.log('Данные перенесены из app_state в отдельные записи (старая запись осталась как копия)'); } } catch (e) { /* старой таблицы нет */ }
      return; // last пуст — первое сохранение запишет всё
    }
    Object.assign(db, merge(rows));
    last = new Map([...split(db)].map(([k, v]) => [k, JSON.stringify(v)]));
  }

  async function doSave() {
    if (mode === 'memory') return;
    if (mode === 'legacy') { await rest('app_state', 'POST', '?on_conflict=id', { id: 1, data: db }, 'resolution=merge-duplicates'); return; }
    const cur = split(db), rows = [], strs = new Map(), day = new Date().toISOString().slice(0, 10);
    for (const [k, v] of cur) { const s = JSON.stringify(v); strs.set(k, s); if (last.get(k) !== s) rows.push({ key: k, data: v }); }
    if (day !== backupDay) rows.push({ key: '~backup:' + day, data: db });
    if (!rows.length) return;
    for (let i = 0; i < rows.length; i += 500) await rest('app_shards', 'POST', '?on_conflict=key', rows.slice(i, i + 500), 'resolution=merge-duplicates'); // обычно один запрос
    last = strs;
    if (day !== backupDay) { backupDay = day; pruneBackups().catch(e => console.error('backup:', e.message)); }
  }
  async function pruneBackups() { // храним последние 14 ежедневных копий
    const j = await rest('app_shards', 'GET', `?select=key&key=like.${encodeURIComponent('~backup:*')}&order=key`), old = (j || []).map(r => r.key).slice(0, -14);
    if (old.length) await rest('app_shards', 'DELETE', `?key=in.(${old.join(',')})`);
  }
  function save() { queue = queue.then(doSave).catch(e => console.error('Сохранение не удалось, повторим при следующем действии:', e.message)); return queue; }

  return { detect, acquire, load, save, release, mode: () => mode, split, merge };
};
module.exports.split = split; module.exports.merge = merge;
