// Админ-панель ТрудПро: страница /admin и API /admin/api/*.
// Включается переменной ADMIN_PASSWORD (длинный уникальный пароль). Без неё панели нет.
const crypto = require('crypto'), fs = require('fs'), path = require('path');

module.exports = function (ctx) {
  const { db, save, notify, A, settle, cancelOrder, removeWorker, BOT } = ctx, PASS = process.env.ADMIN_PASSWORD;
  if (!PASS) return null;
  const PAGE = fs.readFileSync(path.join(__dirname, 'admin.html')), DAY = 864e5, sha = s => crypto.createHash('sha256').update(String(s)).digest();
  const SECRET = sha('adm|' + PASS + '|' + (BOT || '')), fails = {};
  const sign = e => crypto.createHmac('sha256', SECRET).update(String(e)).digest('hex');
  const same = (a, b) => { a = Buffer.from(a); b = Buffer.from(b); return a.length === b.length && crypto.timingSafeEqual(a, b); };
  const authed = req => { const m = /(?:^|;\s*)adm=(\d+)\.([0-9a-f]+)/.exec(req.headers.cookie || ''); return !!m && Number(m[1]) > Date.now() && same(sign(m[1]), m[2]); };
  const body = req => new Promise(r => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e5) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch (e) { r({}); } }); });

  /* ---------- вычисления ---------- */
  const ord = id => db.orders.find(o => o.id === Number(id));
  const real = () => db.orders.filter(o => !o.test); // тестовые заявки администратора в показатели не входят
  const num = o => db.orders.indexOf(o) + 1;
  const final = o => o.status === 'done' || o.status === 'cancelled';
  const doneAt = o => o.doneAt || Math.max(0, ...o.workers.map(w => w.finished || 0)) || o.id;
  const running = o => !final(o) && o.workers.some(w => w.started && !w.finished);
  const waiting = o => !final(o) && o.workers.length > 0 && o.workers.every(w => w.finished);
  const sum = a => a.reduce((x, y) => x + y, 0);
  const nm = u => db.names[u] || u;
  const label = o => o.status === 'cancelled' ? 'Отменён' : o.status === 'done' ? 'Завершён' : o.status === 'awaiting_payment' ? 'Ждёт оплаты' : o.dispute ? 'Спор' : running(o) ? 'В работе' : waiting(o) ? 'Ждёт подтверждения' : o.workers.length < o.need ? 'Ожидает людей' : 'Ждёт начала';
  const series = (n, items, val = () => 1) => { const now = Date.now(), out = Array(n).fill(0); items.forEach(x => { const i = n - 1 - Math.floor((now - x.t) / DAY); if (i >= 0 && i < n) out[i] += val(x); }); return out; };
  const kpi = (days, items, val) => { const s = series(2 * days, items, val), a = sum(s.slice(days)), b = sum(s.slice(0, days)); return { total: a, delta: b ? Math.round((a - b) / b * 100) : null, spark: s.slice(days) }; };
  const chats = () => Object.keys(db.chat).map(uid => { const c = db.chat[uid], real = c.filter(m => !m.bot), last = real[real.length - 1]; return { uid, name: nm(uid), last: last ? last.x : '', t: last ? last.t : 0, unanswered: !!last && last.f === 'u', n: c.length }; }).sort((a, b) => b.t - a.t);
  const attention = () => { const now = Date.now(); return { disputes: db.orders.filter(o => o.dispute && !final(o)).length, support: chats().filter(c => c.unanswered).length, unconfirmed: db.orders.filter(waiting).length, noWorkers: db.orders.filter(o => o.status === 'open' && !o.workers.length && now - o.id > 30 * 60e3).length }; };
  const row = o => ({ id: o.id, n: num(o), short: o.short, city: o.city, address: o.address, phone: o.phone, total: o.total, pay: o.pay, need: o.need, hours: o.hours, rate: o.rate, status: label(o), raw: o.status, test: !!o.test, adminOk: o.adminOk || 0, waiting: waiting(o), date: o.date || '', time: o.time || '', owner: nm(o.owner), ownerId: o.owner, t: o.id, dispute: o.dispute || null, refundDue: o.refundDue || 0, refunded: o.refunded || 0, cancelReason: o.cancelReason || '', workers: o.workers.map(w => ({ uid: w.id, name: nm(w.id), started: w.started || 0, finished: w.finished || 0, extra: w.extra || 0 })) });

  const VIEWS = {
    dashboard(q) {
      const days = [7, 30, 90].includes(+q.get('days')) ? +q.get('days') : 7, now = Date.now(), live = real().filter(o => o.status !== 'awaiting_payment');
      const started = []; real().forEach(o => o.workers.forEach(w => w.started && started.push({ t: w.started })));
      const fees = db.ledger.filter(l => l.type === 'platform_fee'), ac = kpi(days, started);
      const ords = kpi(days, live.map(o => ({ t: o.id }))), fee = kpi(days, fees, x => x.amount), turn = kpi(days, live.filter(o => o.status !== 'cancelled').map(o => ({ t: o.id, v: o.total })), x => x.v);
      const ev = [];
      db.orders.slice(-40).forEach(o => {
        const tag = '№' + num(o); if (o.status !== 'awaiting_payment') ev.push({ t: o.id, title: 'Новый заказ', sub: o.short, tag, c: 'b' });
        o.workers.forEach(w => { if (w.started) ev.push({ t: w.started, title: 'Исполнитель начал смену', sub: nm(w.id), tag, c: 'g' }); });
        if (o.status === 'done') ev.push({ t: doneAt(o), title: 'Заказ завершён', sub: o.short, tag, c: 'p' });
        if (o.status === 'cancelled') ev.push({ t: o.cancelAt || o.id, title: 'Отмена заявки', sub: o.cancelReason || o.short, tag, c: 'x' });
        if (o.dispute) ev.push({ t: o.dispute.t, title: 'Открыт спор', sub: o.short, tag, c: 'o' });
      });
      chats().slice(0, 5).forEach(c => c.unanswered && ev.push({ t: c.t, title: 'Новое обращение в поддержку', sub: c.name, tag: '', c: 'g' }));
      ev.sort((a, b) => b.t - a.t);
      const a = attention();
      return {
        days, kpi: {
          orders: ords, active: { total: real().filter(running).length, delta: ac.delta, spark: ac.spark },
          done: kpi(days, db.orders.filter(o => o.status === 'done').map(o => ({ t: doneAt(o) }))), cancel: kpi(days, db.orders.filter(o => o.status === 'cancelled').map(o => ({ t: o.cancelAt || o.id })))
        },
        chart: { orders: ords.spark, fee: fee.spark, from: now - (days - 1) * DAY }, fin: { turn, fee, waiting: sum(real().filter(waiting).map(o => o.total)), payouts: sum(db.payouts.filter(p => p.status === 'requested' || p.status === 'processing').map(p => p.amount)) },
        activity: ev.slice(0, 6), recent: db.orders.slice(-6).reverse().map(row), attention: a, badges: { orders: db.orders.filter(o => !final(o)).length, support: a.support + a.disputes }, bell: a.disputes + a.support + a.unconfirmed + a.noWorkers
      };
    },
    orders(q) {
      const f = q.get('f') || 'all', s = (q.get('q') || '').toLowerCase(), att = attention();
      let l = db.orders.slice().reverse();
      if (f === 'active') l = l.filter(o => !final(o) && o.status !== 'awaiting_payment'); else if (f === 'shifts') l = l.filter(o => running(o) || waiting(o)); else if (f === 'done') l = l.filter(o => o.status === 'done');
      else if (f === 'cancelled') l = l.filter(o => o.status === 'cancelled'); else if (f === 'attention') l = l.filter(o => (o.dispute || waiting(o) || (o.status === 'open' && !o.workers.length)) && !final(o));
      if (s) l = l.filter(o => (o.short + ' ' + o.address + ' ' + o.city + ' ' + nm(o.owner) + ' ' + num(o)).toLowerCase().includes(s));
      return { orders: l.slice(0, 200).map(row), att };
    },
    users() {
      const ids = new Set([...Object.keys(db.names), ...db.workers, ...db.orders.map(o => o.owner)]);
      return { users: [...ids].map(u => { const done = db.orders.filter(o => o.status === 'done' && o.workers.some(w => w.id === u)).length, own = db.orders.filter(o => o.owner === u && o.status !== 'cancelled' && o.status !== 'awaiting_payment');
        return { uid: u, name: nm(u), worker: db.workers.includes(u), customer: db.orders.some(o => o.owner === u), done, earned: sum(db.earn.filter(e => e.id === u).map(e => e.amt)), bal: db.bal[u] || 0, orders: own.length, spent: sum(own.map(o => o.total)), city: (db.locs[u] || {}).city || '', level: done >= 20 ? 'Профи' : done >= 5 ? 'Опытный' : 'Новичок', blocked: db.blocked[u] || '' }; }).sort((a, b) => b.done - a.done) };
    },
    finance() {
      return { turnover: sum(real().filter(o => o.status !== 'awaiting_payment' && o.status !== 'cancelled').map(o => o.total)), revenue: db.revenue || 0, balances: sum(Object.values(db.bal)), waiting: sum(real().filter(waiting).map(o => o.total)),
        payouts: db.payouts.slice().reverse().slice(0, 50).map(p => ({ ...p, name: nm(p.uid) })), refunds: db.orders.filter(o => o.refundDue).map(row) };
    },
    order(q) { // подробная карточка заявки
      const o = ord(q.get('id')); if (!o) return { ok: false };
      return { ok: true, o: { ...row(o), desc: o.desc, net: o.net, fee: o.fee, feePct: o.feePct, geo: o.geo || '', lat: o.lat, lng: o.lng, payments: db.payments.filter(p => p.orderId === o.id).map(p => ({ kind: p.kind, amount: p.amount, status: p.status })) }, chat: (db.chat[o.owner] || []).slice(-12) };
    },
    support() { return { chats: chats(), disputes: db.orders.filter(o => o.dispute && !final(o)).map(row) }; },
    chat(q) { const uid = q.get('uid'); return { uid, name: nm(uid), msgs: (db.chat[uid] || []).slice(-100) }; },
    settings() { return { fee: db.settings.fee ?? ctx.fee, min: db.settings.min ?? ctx.min, minRate: db.settings.minRate ?? ctx.minRate, autoMin: ctx.autoMin, sys: { bot: !!BOT, supabase: ctx.supabase, payments: ctx.payOn, admins: ctx.admins, storage: ctx.storeMode() } }; }
  };

  const ACTS = {
    async order_cancel(b) { return { ok: !!cancelOrder(ord(b.id), String(b.reason || '').slice(0, 200)) }; },
    async order_settle(b) { const o = ord(b.id); if (!o || final(o) || o.status === 'awaiting_payment' || !o.workers.length) return { ok: false }; delete o.dispute; settle(o, 'admin'); notify(o.owner, `Смена «${o.short}» закрыта администратором`, 'admin'); return { ok: true }; },
    async order_approve(b) { // одобрить автозакрытие: если заказчик не подтвердит смену, она закроется сама через заданное время
      const o = ord(b.id); if (!o || final(o) || o.status === 'awaiting_payment' || !o.workers.length) return { ok: false };
      o.adminOk = Date.now(); notify(o.owner, `Администратор одобрил автозакрытие смены «${o.short}»: если вы не подтвердите её, она закроется автоматически через ${ctx.autoMin} мин после завершения`, 'admin'); return { ok: true };
    },
    async order_unapprove(b) { const o = ord(b.id); if (!o) return { ok: false }; delete o.adminOk; return { ok: true }; },
    async order_remove_worker(b) { return { ok: !!removeWorker(ord(b.id), String(b.uid || ''), String(b.reason || '').slice(0, 200)) }; },
    async order_refunded(b) { const o = ord(b.id); if (!o || !o.refundDue) return { ok: false }; o.refunded = o.refundDue; o.refundDue = 0; return { ok: true }; },
    async dispute_clear(b) { const o = ord(b.id); if (!o) return { ok: false }; delete o.dispute; return { ok: true }; },
    async user_block(b) { if (!b.uid || ctx.isAdmin(b.uid)) return { ok: false }; db.blocked[b.uid] = String(b.reason || 'нарушение правил').slice(0, 100); return { ok: true }; },
    async user_unblock(b) { delete db.blocked[b.uid]; return { ok: true }; },
    payout_release: b => A.payout_release('admin', b, true), payout_reject: b => A.payout_reject('admin', b, true), payout_check: b => A.payout_check('admin', b, true),
    async chat_send(b) { return A.send('admin', { x: b.text, tid: b.uid }, true, 'Поддержка'); },
    async broadcast(b) {
      const text = String(b.text || '').trim().slice(0, 500); if (!text) return { ok: false };
      const to = b.aud === 'workers' ? db.workers : b.aud === 'customers' ? [...new Set(db.orders.map(o => o.owner))] : [...new Set([...Object.keys(db.names), ...db.workers])];
      to.filter(u => !db.blocked[u]).forEach((u, i) => setTimeout(() => { notify(u, text, 'admin'); save(); }, i * 60)); // с паузой, чтобы не упереться в лимиты Telegram
      return { ok: true, count: to.length };
    },
    async settings(b) { const fee = Number(b.fee), min = Number(b.min), minRate = Number(b.minRate ?? ctx.minRate); if (!(fee >= 0 && fee <= 50) || !(min >= 0 && min <= 1e5) || !(minRate >= 0 && minRate <= 1e5)) return { ok: false }; db.settings.fee = fee; db.settings.min = min; db.settings.minRate = minRate; return { ok: true }; }
  };

  return async function (req, res) {
    const [u, qs] = req.url.split('?'), q = new URLSearchParams(qs || '');
    const json = (c, o) => { res.writeHead(c, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
    if (req.method === 'GET' && (u === '/admin' || u === '/admin/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" });
      return res.end(PAGE);
    }
    if (req.method === 'POST' && u === '/admin/api/login') {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean), ip = xff.length ? xff[Math.max(0, xff.length - Number(process.env.TRUST_PROXY_HOPS ?? 1))] : req.socket.remoteAddress; // клиентский заголовок подделать можно, а запись прокси — нет
      const f = fails[ip] = (fails[ip] || []).filter(t => Date.now() - t < 6e5), all = fails['*'] = (fails['*'] || []).filter(t => Date.now() - t < 6e5), b = await body(req);
      if (f.length >= 5 || all.length >= 50) return json(429, { ok: false, err: 'Слишком много попыток. Подождите 10 минут.' });
      if (!same(sha(b.password), sha(PASS))) { f.push(Date.now()); all.push(Date.now()); return json(401, { ok: false, err: 'Неверный пароль' }); }
      const exp = Date.now() + 12 * 36e5; res.setHeader('set-cookie', `adm=${exp}.${sign(exp)}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=43200${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`);
      return json(200, { ok: true });
    }
    if (!authed(req)) return json(401, { ok: false });
    if (req.method === 'POST' && u === '/admin/api/logout') { res.setHeader('set-cookie', 'adm=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0'); return json(200, { ok: true }); }
    if (req.method === 'GET' && u === '/admin/api/backup') { // полная резервная копия данных одним файлом
      res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': `attachment; filename="trudpro-backup-${new Date().toISOString().slice(0, 10)}.json"`, 'cache-control': 'no-store' }); return res.end(JSON.stringify(db));
    }
    if (req.method === 'GET' && u.startsWith('/admin/api/')) { const f = VIEWS[u.slice(11)]; return f ? json(200, f(q)) : json(404, { ok: false }); }
    if (req.method === 'POST' && u === '/admin/api/act') {
      if (req.headers['x-admin'] !== '1') return json(403, { ok: false });
      const b = await body(req), f = Object.prototype.hasOwnProperty.call(ACTS, b.a) ? ACTS[b.a] : null; if (!f) return json(400, { ok: false });
      try { const r = await f(b); await save(); return json(200, r || { ok: false }); } catch (e) { console.error('admin:', e.message); return json(500, { ok: false }); }
    }
    json(404, { ok: false });
  };
};
