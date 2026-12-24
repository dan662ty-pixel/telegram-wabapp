// Запуск (Node.js 18+, без зависимостей):
// BOT_TOKEN=123:ABC ADMIN_IDS=111111111 WEBAPP_URL=https://ваш-домен.ru \
// SUPABASE_URL=https://xxxx.supabase.co SUPABASE_KEY=service_role_ключ node server.js
// Положите рядом index.html и payments.js. Для теста в обычном браузере добавьте DEV=1 (только без реальных платежей).
// Оплата: PAYMENTS_ENABLED=true PAYMENT_PROVIDER=имя PROVIDER_WEBHOOK_SECRET=... (см. payments.js), MIN_WITHDRAW=100.
// FEE_PERCENT=10 (по умолчанию) — комиссия сервиса, которая удерживается с оплаты рабочего.
// Таблицы в Supabase (SQL Editor) — см. README:
//   create table if not exists app_shards (key text primary key, data jsonb not null);  alter table app_shards enable row level security;
// Необязательные переменные: MIN_RATE=450, AUTO_CONFIRM_MIN=15, CONTACT_EMAIL, YANDEX_GEOCODER_KEY, TRUST_PROXY_HOPS=1.
const http = require('http'), fs = require('fs'), crypto = require('crypto'), path = require('path'), zlib = require('zlib');
const BOT = process.env.BOT_TOKEN, WEBAPP = process.env.WEBAPP_URL, PORT = process.env.PORT || 3000, DEV = process.env.DEV === '1';
const ADMINS = (process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean).map(a => /^(tg|u)/.test(a) ? a : 'tg' + a);
const FEE_PERCENT = Number(process.env.FEE_PERCENT ?? 10); // комиссия сервиса, %
const SB = process.env.SUPABASE_URL, SBK = process.env.SUPABASE_KEY; // ключ service_role хранится ТОЛЬКО на сервере
let pay; try { pay = require(process.env.PAYMENTS_MODULE || './payments'); } catch (e) { console.warn('payments.js не найден: оплата отключена'); pay = { enabled: () => false }; }
const PAY_ON = pay.enabled(), MIN_WITHDRAW = Number(process.env.MIN_WITHDRAW ?? 100);
const MIN_RATE = Number(process.env.MIN_RATE ?? 450), MAX_RATE = 100000, AUTO_MIN = Number(process.env.AUTO_CONFIRM_MIN ?? 15); // минимальная ставка, ₽/час; автозакрытие смены, минут
if (DEV && (WEBAPP || process.env.RENDER || PAY_ON)) { console.error('DEV=1 нельзя включать в рабочей среде: любой сможет выдать себя за администратора. Уберите переменную DEV.'); process.exit(1); }
if (PAY_ON && (DEV || !SB || !BOT)) { console.error('Для реальных платежей нужны BOT_TOKEN и Supabase, а DEV должен быть выключен'); process.exit(1); }
const lastWarn = {}, hits = {}, lim = {};
function limited(u, k, max, ms = 60000) { const key = u + '|' + k, now = Date.now(), a = (lim[key] = (lim[key] || []).filter(t => now - t < ms)); if (a.length >= max) return true; a.push(now); return false; } // true — лимит исчерпан
let BOT_USER = ''; // ограничение частоты запросов
let db = { orders: [], bal: {}, earn: [], notes: [], seen: {}, chat: {}, names: {}, workers: [], locs: {}, favs: {}, settings: {}, blocked: {}, payments: [], ledger: [], events: {}, payout: {}, payouts: [] };
const store = require('./store')({ url: SB, key: SBK, db }); // отдельные записи в Supabase, аренда базы, ежедневные копии
const save = () => store.save();
let ready = false, closing = false;
const api = (m, body) => fetch(`https://api.telegram.org/bot${BOT}/${m}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());

/* ===== Уведомления: в приложение + в чат с ботом ===== */
const tgq = []; let tgPause = 0;
function tgSend(chat, text) { if (BOT && tgq.length < 5000) tgq.push({ chat, text, n: 0 }); }
setInterval(async () => { // не больше ~16 сообщений в секунду; при лимите Telegram ждём и повторяем
  if (!tgq.length || Date.now() < tgPause) return; const m = tgq.shift();
  try { const r = await api('sendMessage', { chat_id: m.chat, text: m.text }); if (!r.ok && r.error_code === 429) { tgPause = Date.now() + ((r.parameters && r.parameters.retry_after) || 5) * 1000; if (m.n++ < 3) tgq.unshift(m); } } catch (e) { /* пропускаем */ }
}, 60).unref();
function notify(to, text, from) {
  db.notes.push({ to, text, t: Date.now(), from });
  let n = 0; for (let i = db.notes.length - 1; i >= 0; i--) if (db.notes[i].to === to && ++n > (to === 'w' ? 30 : 60)) { db.notes.splice(i, 1); break; } // у каждого получателя хранится ограниченное число уведомлений
  (to === 'w' ? db.workers.filter(x => x !== from) : [to]).filter(u => u.startsWith('tg')).forEach(u => tgSend(u.slice(2), '🔔 ' + text));
}

/* ===== Проверка, что запрос пришёл из Telegram ===== */
function who(req) { // возвращает пользователя или { why: причина отказа }
  const init = req.headers['x-init'];
  if (init && BOT) {
    const p = new URLSearchParams(init), hash = p.get('hash'); p.delete('hash');
    const str = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
    const key = crypto.createHmac('sha256', 'WebAppData').update(BOT).digest();
    const calc = Buffer.from(crypto.createHmac('sha256', key).update(str).digest('hex'), 'hex'), got = Buffer.from(String(hash), 'hex');
    if (calc.length !== got.length || !crypto.timingSafeEqual(calc, got)) return { why: 'bad_hash' };
    if (Date.now() / 1000 - Number(p.get('auth_date')) > 86400) return { why: 'expired' }; // данные старше суток не принимаем
    try { const u = JSON.parse(p.get('user')); return { uid: 'tg' + u.id, name: u.first_name }; } catch (e) { return { why: 'bad_hash' }; }
  }
  const x = req.headers['x-uid'];
  return DEV && x ? { uid: String(x), name: 'Dev ' + x } : { why: init ? 'no_token' : 'no_init' };
}

/* ===== Геокодер (OpenStreetMap Nominatim; для большой нагрузки замените на платный) ===== */
const UA = { 'User-Agent': 'trudpro/1.0 (' + (process.env.CONTACT_EMAIL || 'укажите-ваш-email') + ')' }, gcache = {};
const norm = x => String(x || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]/g, '');
async function nom(p) { if (gcache[p]) return gcache[p]; try { const j = await (await fetch('https://nominatim.openstreetmap.org/' + p, { headers: UA, signal: AbortSignal.timeout(6000) })).json(); gcache[p] = j; return j; } catch (e) { return null; } }
const cityOf = a => (a && (a.city || a.town || a.village || a.municipality || a.county || a.state)) || '';
async function geocode(q, extra = '', near) { // лучший из 5 вариантов: сначала с номером дома, затем ближайший к центру города
  const j = await nom(`search?format=json&limit=5&addressdetails=1&accept-language=ru&q=${encodeURIComponent(q)}${extra}`);
  if (!Array.isArray(j) || !j.length) return null;
  const l = j.map(r => ({ lat: +r.lat, lng: +r.lon, city: cityOf(r.address), exact: !!(r.address && r.address.house_number) }));
  l.sort((a, b) => (b.exact - a.exact) || (near ? km(a.lat, a.lng, near.lat, near.lng) - km(b.lat, b.lng, near.lat, near.lng) : 0));
  return l[0];
}
function expandAddr(a) { // «ул.» → «улица» и т.п.: так адрес находится точнее
  return String(a).replace(/(?<![а-яё])ул\.?\s/gi, 'улица ').replace(/(?<![а-яё])(пр-т|пр-кт|просп)\.?\s/gi, 'проспект ').replace(/(?<![а-яё])пер\.?\s/gi, 'переулок ').replace(/(?<![а-яё])наб\.?\s/gi, 'набережная ').replace(/(?<![а-яё])ш\.?\s/gi, 'шоссе ').replace(/(?<![а-яё])б-р\.?\s/gi, 'бульвар ').replace(/(?<![а-яё])пл\.?\s/gi, 'площадь ');
}
const km = (a, b, c, e) => { const r = x => x * Math.PI / 180, h = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(e - b) / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
function cleanAddr(a) { return String(a).replace(/(?<![а-яёa-z])(кв|квартира|оф|офис|эт|этаж|подъезд|под|комн)\.?\s*\d+[а-яa-z]?/gi, '').replace(/(?<![а-яёa-z])д(ом)?\.?\s*(?=\d)/gi, '').replace(/[,;]\s*[,;]+/g, ',').replace(/[,;\s]+$/g, '').replace(/\s+/g, ' ').trim(); }
const cityCenters = {};
async function cityCenter(city) { const k = norm(city); if (cityCenters[k]) return cityCenters[k]; const g = (await geoCity(city)) || (await geocode(city)); if (g) cityCenters[k] = g; return g; }
async function yandex(q) { // необязательный точный геокодер для РФ: переменная YANDEX_GEOCODER_KEY
  try {
    const j = await (await fetch(`https://geocode-maps.yandex.ru/1.x/?apikey=${process.env.YANDEX_GEOCODER_KEY}&format=json&results=1&lang=ru_RU&geocode=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(5000) })).json();
    const g = j.response.GeoObjectCollection.featureMember[0]?.GeoObject; if (!g) return null;
    const [lng, lat] = g.Point.pos.split(' ').map(Number), m = g.metaDataProperty.GeocoderMetaData;
    return { lat, lng, geo: ['exact', 'number', 'near'].includes(m.precision) ? 'addr' : m.precision === 'street' ? 'street' : 'city' };
  } catch (e) { return null; }
}
async function locate(o) { // координаты по адресу внутри города: addr — дом, street — улица, city — центр города
  const addr = expandAddr(cleanAddr(o.address)), c = await cityCenter(o.city), canon = (c && c.city) || '';
  if (process.env.YANDEX_GEOCODER_KEY) { const y = await yandex(`${o.city}, ${addr}`); if (y && (!c || km(y.lat, y.lng, c.lat, c.lng) < 80)) return { lat: y.lat, lng: y.lng, geo: y.geo, cityCanon: canon }; }
  const cc = process.env.GEO_COUNTRY || 'ru', box = c ? `&viewbox=${c.lng - 0.5},${c.lat + 0.35},${c.lng + 0.5},${c.lat - 0.35}&bounded=1` : '';
  let g = await geocode(`${addr}, ${o.city}`, `&countrycodes=${cc}${box}`, c);
  if (!g && box) g = await geocode(`${addr}, ${o.city}`, `&countrycodes=${cc}`, c);
  if (g && c && km(g.lat, g.lng, c.lat, c.lng) > 80) g = null; // нашлось в другом городе — не доверяем
  if (g) return { lat: g.lat, lng: g.lng, geo: g.exact ? 'addr' : 'street', cityCanon: canon || g.city };
  return c ? { lat: c.lat, lng: c.lng, geo: 'city', cityCanon: canon } : null;
}
async function regeocode() { // при старте уточняем координаты заявок, найденных неточно
  const list = db.orders.filter(o => o.status !== 'done' && o.status !== 'cancelled' && !['addr', 'pin'].includes(o.geo)).slice(-40);
  for (const o of list) { const g = await locate(o); if (g) { o.lat = g.lat; o.lng = g.lng; o.geo = g.geo; if (g.cityCanon) o.cityKey = norm(g.cityCanon); } await new Promise(r => setTimeout(r, 1200)); }
  if (list.length) await save();
}
const newId = () => { let i = Date.now(); while (db.orders.some(x => x.id === i)) i++; return i; };
async function reverse(lat, lng) {
  const j = await nom(`reverse?format=json&zoom=10&addressdetails=1&accept-language=ru&lat=${lat.toFixed(2)}&lon=${lng.toFixed(2)}`), c = j && j.address ? cityOf(j.address) : '';
  if (c) return c;
  try { const k = await (await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lng}&localityLanguage=ru`, { signal: AbortSignal.timeout(4000) })).json(); return k.city || k.locality || ''; } catch (e) { return ''; } // запасной сервис
}
async function geoCity(q) { // поиск города по названию (запасной сервис, не требует ключа)
  try { const j = await (await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=1&language=ru&format=json`, { signal: AbortSignal.timeout(4000) })).json(), r = j.results && j.results[0]; return r ? { lat: r.latitude, lng: r.longitude, city: r.name } : null; } catch (e) { return null; }
}
const namesFor = u => { const ids = new Set(db.favs[u] || []); db.orders.filter(o => o.owner === u).forEach(o => o.workers.forEach(w => ids.add(w.id))); const r = {}; ids.forEach(i => r[i] = db.names[i]); return r; };
const ord = id => db.orders.find(o => o.id === id);
/* ===== Деньги: платежи, проводки, выплаты (суммы в целых рублях) ===== */
const rid = () => crypto.randomBytes(8).toString('hex');
const admins = (text, from) => ADMINS.forEach(a => notify(a, text, from));
let lk = null;
function ledger(e) { if (!lk) lk = new Set(db.ledger.map(x => x.k)); const k = [e.orderId, e.type, e.wid, e.ref].join('|'); if (!lk.has(k)) { lk.add(k); db.ledger.push({ ...e, k, t: Date.now() }); } }
function credit(wid, o, gross, ref) { // начислить рабочему оплату (после комиссии), записать проводки
  const fee = Math.round(gross * (o.feePct || 0) / 100), net = gross - fee;
  db.revenue = (db.revenue || 0) + fee; db.bal[wid] = (db.bal[wid] || 0) + net; db.earn.push({ id: wid, amt: net, t: Date.now() });
  ledger({ orderId: o.id, type: 'platform_fee', wid, ref, amount: fee }); ledger({ orderId: o.id, type: 'worker_payable', wid, ref, amount: net });
  return net;
}
const newPayment = p => { const x = { id: rid(), status: 'pending', t: Date.now(), ...p }; db.payments.push(x); return x; };
function applyExt(o, w, p) { // продление вступает в силу
  delete w.ext; o.total += p.g;
  if (o.status === 'done') { if (w.test) return; const net = credit(w.id, o, p.g, 'ext' + p.id); notify(w.id, `Продление «${o.short}» оплачено: +${net} ₽ зачислено`, o.owner); return; }
  w.extra = (w.extra || 0) + p.h; w.extraPay = (w.extraPay || 0) + p.g;
  notify(w.id, `Продление «${o.short}» на ${p.h} ч подтверждено: +${p.g - Math.round(p.g * (o.feePct || 0) / 100)} ₽`, o.owner);
}
function applyPayment(p) { // вызывать только после проверки платежа у провайдера; повторный вызов безопасен
  if (p.status === 'succeeded') return;
  p.status = 'succeeded'; p.paidAt = Date.now();
  const o = ord(p.orderId); if (!o) return;
  ledger({ orderId: o.id, type: 'customer_payment', ref: p.id, amount: p.amount });
  if (p.kind === 'order') {
    o.status = 'open'; delete o.pid;
    notify(o.owner, `Оплата ${p.amount} ₽ получена. Заявка «${o.short}» опубликована`, 'system');
    notify('w', `Новая заявка: ${o.short} — вы получите ${o.net} ₽ за ${o.hours} ч`, o.owner);
  } else { const w = o.workers.find(x => x.id === p.wid); if (w) applyExt(o, w, p); }
}
function applyPayoutStatus(po, st) {
  if (st === 'succeeded' && po.status !== 'paid') {
    po.status = 'paid'; ledger({ orderId: 'payout', type: 'worker_payout', wid: po.uid, ref: po.id, amount: po.amount });
    notify(po.uid, `Выплата ${po.amount} ₽ отправлена`, 'system');
  } else if (st === 'failed' && po.status === 'processing') {
    po.status = 'failed'; db.bal[po.uid] = (db.bal[po.uid] || 0) + po.amount;
    notify(po.uid, `Выплата ${po.amount} ₽ не прошла, деньги вернулись на баланс`, 'system'); admins(`Выплата ${po.amount} ₽ не прошла`, 'system');
  }
}
const curMinRate = () => db.settings.minRate ?? MIN_RATE, curFee = () => db.settings.fee ?? FEE_PERCENT, curMin = () => db.settings.min ?? MIN_WITHDRAW;
function settle(o, actor) { // закрыть заявку и начислить деньги исполнителям
  o.status = 'done'; o.doneAt = Date.now();
  o.workers.forEach(w => {
    if (w.test) { notify(w.id, `Тестовая смена «${o.short}» закрыта, оплата не начисляется`, actor); return; } // смена администратора — проверка, деньги не двигаются
    const net = credit(w.id, o, (o.pay || 0) + (w.extraPay || 0), 'main'); notify(w.id, `Оплата ${net} ₽ за «${o.short}» начислена`, actor);
  });
}
function cancelOrder(o, reason, by) { // отмена заявки: by='customer' — заказчиком, иначе администратором
  if (!o || o.status === 'done' || o.status === 'cancelled') return false;
  const mine = by === 'customer', paid = !o.test && db.payments.some(p => p.orderId === o.id && p.status === 'succeeded');
  o.status = 'cancelled'; o.cancelAt = Date.now(); o.cancelReason = reason || ''; o.cancelBy = mine ? 'customer' : 'admin';
  db.payments.forEach(p => { if (p.orderId === o.id && p.status === 'pending') p.status = 'cancelled'; });
  if (paid) { o.refundDue = o.total || 0; ledger({ orderId: o.id, type: 'refund_due', ref: 'cancel', amount: o.refundDue }); }
  notify(o.owner, mine ? `Вы отменили заявку «${o.short}»${paid ? '. Возврат оплаты оформит администратор' : ''}` : `Заявка «${o.short}» отменена администратором${reason ? ': ' + reason : ''}${paid ? '. Возврат оплаты оформит администратор' : ''}`, mine ? 'system' : 'admin');
  o.workers.forEach(w => notify(w.id, mine ? `Заказчик отменил заявку «${o.short}»` : `Заявка «${o.short}» отменена администратором`, mine ? o.owner : 'admin'));
  if (mine && paid) admins(`Заказчик отменил оплаченную заявку «${o.short}»: нужен возврат ${o.refundDue} ₽`, o.owner);
  return true;
}
function removeWorker(o, wid, reason) { // администратор снимает исполнителя с заявки
  if (!o || o.status === 'done' || o.status === 'cancelled') return false;
  const i = o.workers.findIndex(w => w.id === wid); if (i < 0) return false;
  const w = o.workers.splice(i, 1)[0];
  db.payments.forEach(p => { if (p.orderId === o.id && p.wid === wid && p.status === 'pending') p.status = 'cancelled'; });
  if (w.extraPay && !o.test) { o.total -= w.extraPay; o.refundDue = (o.refundDue || 0) + w.extraPay; ledger({ orderId: o.id, type: 'refund_due', wid, ref: 'remove', amount: w.extraPay }); } // оплаченное продление — к возврату
  if (o.status === 'full' && o.workers.length < o.need) o.status = 'open';
  notify(wid, `Администратор снял вас с заявки «${o.short}»${reason ? ': ' + reason : ''}`, 'admin');
  notify(o.owner, `Исполнитель снят с заявки «${o.short}» администратором (${o.workers.length}/${o.need})${reason ? ': ' + reason : ''}`, 'admin');
  return true;
}
async function autoTick() { // автозакрытие: смена закрывается сама через AUTO_MIN минут после завершения, если администратор одобрил автозакрытие
  const now = Date.now(); let n = 0;
  for (const o of db.orders) {
    if (o.status === 'done' || o.status === 'cancelled' || o.dispute || !o.adminOk || !o.workers.length || !o.workers.every(w => w.finished)) continue;
    if (now - Math.max(...o.workers.map(w => w.finished)) < AUTO_MIN * 60000) continue;
    settle(o, 'system'); notify(o.owner, `Смена «${o.short}» закрыта автоматически: подтверждение не поступило в течение ${AUTO_MIN} мин`, 'system'); n++;
  }
  if (n) await save();
}
function housekeeping() { // чистка: данные не должны расти бесконечно
  const now = Date.now(), cut = now - 120 * 864e5;
  db.earn = db.earn.filter(e => e.t >= cut);
  Object.keys(db.chat).forEach(u => { if (db.chat[u].length > 200) db.chat[u] = db.chat[u].slice(-200); });
  if (db.notes.length > 20000) db.notes = db.notes.slice(-20000);
  for (const k of Object.keys(lim)) { lim[k] = lim[k].filter(t => now - t < 120000); if (!lim[k].length) delete lim[k]; }
  for (const k of Object.keys(hits)) { hits[k] = hits[k].filter(t => now - t < 60000); if (!hits[k].length) delete hits[k]; }
  if (Object.keys(gcache).length > 3000) for (const k of Object.keys(gcache)) delete gcache[k];
}
const A = {
  role(u, b) { db.workers = db.workers.filter(x => x !== u); if (b.r === 'worker') db.workers.push(u); return { ok: true }; },
  async pay(u, b) {
    const d = b.draft || {}, s = (k, n) => String(d[k] || '').trim().slice(0, n), test = ADMINS.includes(u); // заявки администратора — тестовые: без оплаты, берёт только администратор
    const o = { id: newId(), owner: u, desc: s('desc', 2000), short: s('short', 100), city: s('city', 80), address: s('address', 200), phone: s('phone', 40), date: s('date', 10), time: s('time', 5), hours: Number(d.hours) || 0, rate: Number(d.rate) || 0, need: Math.min(4, Math.max(1, parseInt(d.need) || 1)), status: 'open', workers: [] };
    if (test) o.test = true;
    if (!o.desc || !o.short || !o.city || !o.address || !o.phone) return { ok: false, err: 'Заполните все поля' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date) || !/^\d{2}:\d{2}$/.test(o.time) || o.date < new Date(Date.now() - 864e5).toISOString().slice(0, 10)) return { ok: false, err: 'Укажите дату и время в будущем' };
    if (!(o.hours >= 2 && o.hours <= 24)) return { ok: false, err: 'Оформление возможно минимально от двух часов (максимум 24)' };
    if (!(o.rate >= curMinRate())) return { ok: false, err: `Минимальная ставка — ${curMinRate()} ₽ в час` };
    if (!(o.rate <= MAX_RATE)) return { ok: false, err: `Максимальная ставка — ${MAX_RATE} ₽ в час` };
    o.pay = Math.round(o.rate * o.hours); const fp = curFee(); o.fee = Math.round(o.pay * fp / 100); o.feePct = fp; o.net = o.pay - o.fee; o.total = o.pay * o.need; // заказчик платит полную сумму, рабочий получает net; всё считается на сервере
    const pl = Number(d.lat), pg = Number(d.lng), pinned = d.lat != null && d.lat !== '' && isFinite(pl) && isFinite(pg) && Math.abs(pl) <= 90 && Math.abs(pg) <= 180; // точка, подтверждённая заказчиком на карте
    const c0 = pinned ? await cityCenter(o.city) : null;
    if (pinned && c0 && km(pl, pg, c0.lat, c0.lng) > 200) return { ok: false, err: 'Метка на карте слишком далеко от указанного города. Проверьте место.' };
    o.cid = String(d.cid || '').slice(0, 40); o.sig = crypto.createHash('sha256').update([o.short, o.desc, o.city, o.address, o.phone, o.date, o.time, o.hours, o.rate, o.need].join('|')).digest('hex'); // отпечаток для защиты от дублей
    const dup = db.orders.find(x => x.owner === u && ((o.cid && x.cid === o.cid) || (Date.now() - x.id < 60000 && x.sig === o.sig))); // защита от дублей: двойное нажатие, повторный запрос
    if (dup) return { ok: true, id: dup.id, pid: dup.pid };
    o.id = newId(); // номер выдаётся уже после проверки на дубли
    if (PAY_ON && !test) { o.status = 'awaiting_payment'; const p = newPayment({ kind: 'order', orderId: o.id, amount: o.total }); o.pid = p.id; } // заявка станет видна рабочим после оплаты
    o.cityKey = norm(o.city); db.orders.push(o); // сначала сохраняем заявку, потом определяем координаты
    if (pinned) { o.lat = pl; o.lng = pg; o.geo = 'pin'; if (c0 && c0.city) o.cityKey = norm(c0.city); }
    else { const g = await locate(o); if (g) { o.lat = g.lat; o.lng = g.lng; o.geo = g.geo; if (g.cityCanon) o.cityKey = norm(g.cityCanon); } }
    if (test) return { ok: true, id: o.id, test: true }; // тестовая заявка: никого не оповещаем, оплаты нет
    if (PAY_ON) return { ok: true, id: o.id, pid: o.pid };
    notify('w', `Новая заявка: ${o.short} — вы получите ${o.net} ₽ за ${o.hours} ч`, u); return { ok: true, id: o.id }; // без платёжной системы — публикуется сразу (заглушка)
  },
  async geo(u, b) { // подсказка для карты: где, по мнению сервера, находится адрес
    if (limited(u, 'geo', 8)) return { ok: false, err: 'Слишком много запросов. Подождите минуту.' };
    const city = String(b.city || '').slice(0, 80), address = String(b.address || '').slice(0, 200);
    if (!city || !address) return { ok: false };
    const g = await locate({ city, address }); return g ? { ok: true, lat: g.lat, lng: g.lng, geo: g.geo } : { ok: false };
  },
  setpin(u, b) { // заказчик уточняет место своей заявки на карте
    const o = ord(b.id), lat = Number(b.lat), lng = Number(b.lng);
    if (!o || o.owner !== u || o.status === 'done' || o.status === 'cancelled' || !isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return { ok: false, err: 'Не удалось сохранить место' };
    o.lat = lat; o.lng = lng; o.geo = 'pin'; return { ok: true };
  },
  cancel_own(u, b) { // заказчик отменяет заявку, пока она открыта и никто не начал работу
    const o = ord(b.id);
    if (!o || o.owner !== u || !['open', 'full', 'awaiting_payment'].includes(o.status) || o.workers.some(w => w.started)) return { ok: false, err: 'Заявку уже нельзя отменить' }; // пока никто не начал смену
    return { ok: cancelOrder(o, String(b.reason || '').slice(0, 200), 'customer') };
  },
  take(u, b) {
    const o = ord(b.id), adm = ADMINS.includes(u);
    if (!o || o.status !== 'open' || o.workers.length >= o.need || o.workers.some(w => w.id === u)) return { ok: false };
    if (o.owner === u && !adm) return { ok: false, err: 'Нельзя взять собственную заявку.' };
    if (o.test && !adm) return { ok: false, err: 'Эта заявка недоступна.' };
    if (db.orders.some(x => x.status !== 'done' && x.status !== 'cancelled' && x.workers.some(w => w.id === u && !w.finished))) return { ok: false, err: 'У вас уже есть активная заявка. Завершите её, чтобы взять новую.' }; // одна активная заявка за раз
    o.workers.push(adm ? { id: u, test: true } : { id: u }); // смена администратора — проверка: деньги не начисляются notify(o.owner, `Заявку «${o.short}» взял рабочий: ${o.workers.length}/${o.need}`, u);
    if (o.workers.length >= o.need) { o.status = 'full'; notify(o.owner, `Все места в заявке «${o.short}» заняты`, u); }
    return { ok: true };
  },
  start(u, b) {
    const o = ord(b.id), w = o && o.workers.find(x => x.id === u); if (!w || o.status === 'cancelled' || w.started) return { ok: false };
    w.started = Date.now(); notify(o.owner, `Смена началась: «${o.short}»`, u); return { ok: true };
  },
  finish(u, b) {
    const o = ord(b.id), w = o && o.workers.find(x => x.id === u); if (!w || o.status === 'cancelled' || !w.started || w.finished) return { ok: false };
    w.finished = Date.now(); delete w.ext; notify(o.owner, `Рабочий закончил «${o.short}». Подтвердите конец смены`, u); return { ok: true };
  },
  confirm(u, b) {
    const o = ord(b.id);
    if (!o || o.owner !== u || o.status === 'done' || o.status === 'cancelled' || o.dispute || !o.workers.length || !o.workers.every(w => w.finished)) return { ok: false };
    settle(o, u); return { ok: true };
  },
  dispute(u, b) { // спор по заявке: открывает заказчик или исполнитель, решает администратор
    const o = ord(b.id);
    if (!o || o.status === 'done' || o.status === 'cancelled' || o.dispute || !(o.owner === u || o.workers.some(w => w.id === u))) return { ok: false };
    o.dispute = { by: u, t: Date.now(), reason: String(b.reason || 'Открыт пользователем').slice(0, 300) };
    admins(`Открыт спор по заявке «${o.short}» (${db.names[u] || u})`, u); return { ok: true };
  },
  extend(u, b) { // рабочий просит продлить смену
    const o = ord(b.id), w = o && o.workers.find(x => x.id === u), h = Number(b.h);
    if (!w || o.status === 'cancelled' || !w.started || w.finished || w.ext || !(h >= 0.5 && h <= 12)) return { ok: false };
    w.ext = { h, t: Date.now() };
    notify(o.owner, `${db.names[u] || 'Рабочий'} просит продлить «${o.short}» на ${h} ч. Доплата: ${Math.round(o.rate * h)} ₽`, u);
    return { ok: true };
  },
  ext_answer(u, b) { // заказчик подтверждает/отклоняет продление
    const o = ord(b.id), w = o && o.owner === u && o.workers.find(x => x.id === b.wid);
    if (!w || !w.ext) return { ok: false };
    const h = w.ext.h, g = Math.round(o.rate * h);
    if (!b.ok) { const p = w.ext.pid && db.payments.find(x => x.id === w.ext.pid); if (p && p.status === 'pending') p.status = 'cancelled'; delete w.ext; notify(w.id, `Заказчик отклонил продление «${o.short}»`, u); return { ok: true }; }
    if (w.ext.pid) return { ok: true, pid: w.ext.pid };
    if (PAY_ON && !o.test) { const p = newPayment({ kind: 'ext', orderId: o.id, wid: w.id, amount: g, h, g }); w.ext.pid = p.id; return { ok: true, pid: p.id }; } // вступит в силу после оплаты
    applyExt(o, w, { id: rid(), h, g }); return { ok: true }; // без платёжной системы — сразу (заглушка)
  },
  async loc(u, b) { // местоположение рабочего: координаты или город вручную
    if (limited(u, 'geo', 8)) return { ok: false, err: 'Слишком много запросов. Подождите минуту.' };
    let lat = Number(b.lat), lng = Number(b.lng), city = '';
    if (b.city) { const q = String(b.city).slice(0, 80), g = (await geoCity(q)) || (await geocode(q)); if (!g) return { ok: false, err: 'Город не найден. Проверьте название.' }; lat = g.lat; lng = g.lng; city = g.city || String(b.city); }
    else { if (!isFinite(lat) || !isFinite(lng)) return { ok: false, err: 'Не удалось получить координаты' }; city = await reverse(lat, lng); }
    db.locs[u] = { lat, lng, city, key: norm(city) }; return { ok: true };
  },
  fav(u, b) { // избранные рабочие (только те, кто работал у заказчика)
    const l = db.favs[u] = db.favs[u] || [], i = l.indexOf(b.w);
    if (i >= 0) l.splice(i, 1);
    else { if (!db.orders.some(o => o.owner === u && o.workers.some(w => w.id === b.w))) return { ok: false }; l.push(b.w); }
    return { ok: true };
  },
  invite(u, b) { // приглашение избранного рабочего на открытую заявку
    const o = ord(b.id);
    if (!o || o.owner !== u || o.status !== 'open' || !(db.favs[u] || []).includes(b.w)) return { ok: false };
    o.invited = o.invited || []; if (!o.invited.includes(b.w)) o.invited.push(b.w);
    notify(b.w, `Заказчик приглашает вас на смену «${o.short}»: ${o.net} ₽ за ${o.hours} ч`, u); return { ok: true };
  },
  async checkout(u, b) { // создать платёж у провайдера и вернуть ссылку на оплату
    const p = db.payments.find(x => x.id === b.pid), o = p && ord(p.orderId);
    if (!PAY_ON || !p || !o || o.owner !== u || p.status === 'succeeded') return { ok: false };
    if (p.url) return { ok: true, url: p.url };
    try {
      const r = await pay.createCustomerCheckout({ paymentId: p.id, amount: p.amount, description: `${p.kind === 'ext' ? 'Продление смены' : 'Заявка'} «${o.short}»`, idempotencyKey: 'pay-' + p.id });
      p.provider = r.providerPaymentId; p.url = r.confirmationUrl; return { ok: true, url: p.url };
    } catch (e) { console.error('checkout:', e.message); return { ok: false, err: 'Платёжная система временно недоступна' }; }
  },
  async check_payment(u, b) { // «Я оплатил»: статус берём у провайдера
    const p = db.payments.find(x => x.id === b.pid), o = p && ord(p.orderId);
    if (!PAY_ON || !p || !o || o.owner !== u) return { ok: false };
    if (p.status !== 'succeeded' && p.provider) {
      try { const v = await pay.verifyProviderPayment({ providerPaymentId: p.provider }); if (v.status === 'succeeded') { if (v.amount === p.amount) applyPayment(p); else console.error('Сумма платежа не совпала:', p.id); } }
      catch (e) { console.error('check_payment:', e.message); }
    }
    return { ok: true, status: p.status };
  },
  payout_details(u, b) { // реквизиты рабочего для выплаты по СБП
    const phone = String(b.phone || '').replace(/[\s()-]/g, ''), bankId = String(b.bankId || '').trim();
    if (!/^\+7\d{10}$/.test(phone)) return { ok: false, err: 'Телефон в формате +7XXXXXXXXXX' };
    if (!/^[a-zA-Z0-9_-]{2,64}$/.test(bankId)) return { ok: false, err: 'Некорректный идентификатор банка' };
    db.payout[u] = { phone, bankId }; return { ok: true };
  },
  withdraw(u) { // заявка на вывод всего баланса; деньги резервируются сразу
    const d = db.payout[u], amount = db.bal[u] || 0;
    if (!PAY_ON) return { ok: false, err: 'Вывод станет доступен после подключения оплаты' };
    if (!d) return { ok: false, err: 'Сначала укажите реквизиты' };
    if (db.payouts.some(p => p.uid === u && (p.status === 'requested' || p.status === 'processing'))) return { ok: false, err: 'Предыдущая выплата ещё обрабатывается' };
    if (amount < curMin()) return { ok: false, err: `Минимум для вывода ${curMin()} ₽` };
    db.bal[u] = 0; db.payouts.push({ id: rid(), uid: u, amount, status: 'requested', t: Date.now() });
    admins(`Заявка на выплату ${amount} ₽ от ${db.names[u] || u}`, u); return { ok: true };
  },
  async payout_release(u, b, isA) { // только администратор
    const po = isA && db.payouts.find(x => x.id === b.id), d = po && db.payout[po.uid];
    if (!po || po.status !== 'requested' || !PAY_ON || !d) return { ok: false, err: 'Нельзя выплатить' };
    po.status = 'processing'; await save(); // фиксируем до обращения к провайдеру, чтобы не выплатить дважды
    try { const r = await pay.createWorkerPayout({ payoutId: po.id, amount: po.amount, phone: d.phone, bankId: d.bankId, idempotencyKey: 'payout-' + po.id }); po.provider = r.providerPayoutId; return { ok: true }; }
    catch (e) { po.status = 'requested'; console.error('payout:', e.message); return { ok: false, err: 'Провайдер не принял выплату' }; }
  },
  async payout_check(u, b, isA) {
    const po = isA && db.payouts.find(x => x.id === b.id);
    if (!po || po.status !== 'processing' || !po.provider) return { ok: false };
    try { const v = await pay.verifyProviderPayout({ providerPayoutId: po.provider }); applyPayoutStatus(po, v.status); return { ok: true, status: po.status }; }
    catch (e) { console.error('payout_check:', e.message); return { ok: false }; }
  },
  payout_reject(u, b, isA) {
    const po = isA && db.payouts.find(x => x.id === b.id);
    if (!po || po.status !== 'requested') return { ok: false };
    po.status = 'rejected'; db.bal[po.uid] = (db.bal[po.uid] || 0) + po.amount;
    notify(po.uid, `Заявка на выплату ${po.amount} ₽ отклонена, деньги на балансе`, u); return { ok: true };
  },
  seen(u) { db.seen[u] = Date.now(); return { ok: true }; },
  send(u, b, isA, name) {
    const x = String(b.x || '').trim().slice(0, 2000); if (!x) return { ok: false };
    if (!isA && limited(u, 'chat', 8)) return { ok: false, err: 'Слишком часто. Подождите минуту.' };
    const tid = isA && b.tid ? b.tid : u, c = db.chat[tid] = db.chat[tid] || [];
    c.push({ f: isA ? 'a' : 'u', x, t: Date.now() }); if (c.length > 200) c.splice(0, c.length - 200);
    if (isA) notify(tid, 'Ответ поддержки: ' + x, u);
    else {
      db.names[u] = name || u;
      if (c.length === 1) c.push({ f: 'a', x: 'Спасибо за обращение! Администратор ответит вам здесь.', t: Date.now(), bot: true });
      if (!limited('admins', 'sup:' + u, 1, 60000)) ADMINS.forEach(a => notify(a, `💬 Поддержка от ${db.names[u]}: ${x}`, u)); // админу в бот и в админ-панель, не чаще раза в минуту от одного человека
    }
    return { ok: true };
  }
};

let adminPanel = null;
try { adminPanel = require('./admin')({ db, save, notify, A, settle, cancelOrder, removeWorker, BOT, fee: FEE_PERCENT, min: MIN_WITHDRAW, minRate: MIN_RATE, autoMin: AUTO_MIN, storeMode: () => store.mode(), supabase: !!SB, payOn: PAY_ON, admins: ADMINS.length, isAdmin: u => ADMINS.includes(u) }); }
catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; console.warn('admin.js не найден: админ-панель отключена'); }

/* ===== Что видит конкретный пользователь ===== */
function viewOrder(o, u, isA) { // другим людям — только то, что им нужно (без телефона, описания, ставки и комиссии)
  if (isA || o.owner === u) { const { sig, cid, ...r } = o; return r; }
  const w = o.workers.find(x => x.id === u);
  const base = { id: o.id, short: o.short, city: o.city, cityKey: o.cityKey, address: o.address, date: o.date, time: o.time, hours: o.hours, need: o.need, status: o.status, net: o.net, lat: o.lat, lng: o.lng, geo: o.geo, invited: (o.invited || []).includes(u) ? [u] : [] };
  base.workers = o.workers.map(x => x.id === u ? { id: x.id, started: x.started, finished: x.finished, extra: x.extra, test: x.test, ext: x.ext ? { h: x.ext.h } : undefined } : { started: x.started, finished: x.finished });
  if (!w) return base;
  const g = (o.pay || 0) + (w.extraPay || 0), pct = o.feePct || 0, ext = {};
  for (let h = 0.5; h <= 12; h += 0.5) { const gg = Math.round(o.rate * h); ext[h] = gg - Math.round(gg * pct / 100); } // сколько рабочий получит за продление
  return { ...base, desc: o.desc, phone: o.phone, dispute: !!o.dispute, cancelReason: o.cancelReason, mynet: w.test ? 0 : g - Math.round(g * pct / 100), extNet: ext };
}
function view(u, isA) {
  const has = o => o.owner === u || o.workers.some(w => w.id === u);
  return {
    orders: db.orders.filter(o => has(o) || (o.status === 'open' && (!o.test || isA))).map(o => viewOrder(o, u, isA)),
    bal: { [u]: db.bal[u] || 0 }, loc: db.locs[u] || null, favs: db.favs[u] || [], earn: db.earn.filter(e => e.id === u),
    notes: db.notes.filter(n => n.to === u || n.to === 'w').slice(-100), seen: { [u]: db.seen[u] || 0 },
    chat: isA ? Object.fromEntries(Object.entries(db.chat).map(([k, v]) => [k, v.slice(-30)])) : { [u]: (db.chat[u] || []).slice(-100) },
    names: isA ? db.names : namesFor(u), revenue: isA ? (db.revenue || 0) : 0, pay: { on: PAY_ON, min: curMin(), fee: curFee(), bot: BOT_USER, minRate: curMinRate(), autoMin: AUTO_MIN },
    payout: db.payout[u] ? { phone: db.payout[u].phone.slice(0, 2) + '•••••' + db.payout[u].phone.slice(-4), bankId: db.payout[u].bankId } : null,
    payouts: isA ? db.payouts.filter(p => p.status === 'requested' || p.status === 'processing') : db.payouts.filter(p => p.uid === u).slice(-10)
  };
}

const SEC = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }, files = {};
const hsts = req => req.headers['x-forwarded-proto'] === 'https' ? { 'strict-transport-security': 'max-age=15552000' } : {};
function sendFile(req, res, name, type, extra = {}) { // страница читается один раз, отдаётся сжатой и с проверкой «не изменилась ли»
  let f = files[name]; if (!f) { const raw = fs.readFileSync(path.join(__dirname, name)); f = files[name] = { raw, gz: zlib.gzipSync(raw), etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) + '"' }; }
  const h = { 'content-type': type, etag: f.etag, 'cache-control': 'no-cache', ...SEC, ...extra };
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, h); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || ''); if (gz) h['content-encoding'] = 'gzip'; h.vary = 'accept-encoding';
  res.writeHead(200, h); res.end(gz ? f.gz : f.raw);
}

function route(req, res) {
  const json = (c, o) => { res.writeHead(c, { 'content-type': 'application/json', 'cache-control': 'no-store', ...SEC }); res.end(JSON.stringify(o)); }, url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/health') return json(200, { ok: true, ready, adminPanel: !!adminPanel });
  if (adminPanel && req.url.startsWith('/admin')) { if (!ready && req.url.startsWith('/admin/api')) return json(503, { ok: false, why: 'starting' }); return adminPanel(req, res).catch(e => { console.error('admin:', e.message); try { json(500, { ok: false }); } catch (x) { /* ответ уже отправлен */ } }); }
  if (req.method === 'GET' && ['/', '/index.html'].includes(url)) return sendFile(req, res, 'index.html', 'text/html; charset=utf-8', { 'content-security-policy': "object-src 'none'; base-uri 'none'; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org", ...hsts(req) });
  if (!ready) return json(503, { ok: false, why: 'starting' }); // копия сервера ещё запускается или останавливается
  if (req.method === 'POST' && req.url === '/api/provider/webhook') { // вебхук провайдера (без авторизации Telegram, но с проверкой подписи)
    if (!PAY_ON) return json(404, { ok: false });
    let raw = ''; req.on('data', c => { raw += c; if (raw.length > 1e5) req.destroy(); });
    return req.on('end', async () => {
      try {
        const ev = pay.parseWebhook(req.headers, raw); // проверка подписи — внутри адаптера
        if (db.events[ev.eventId]) return json(200, { ok: true }); // повторная доставка
        let handled = false;
        if (ev.providerPaymentId) {
          const p = db.payments.find(x => x.provider === ev.providerPaymentId); if (!p) return json(404, { ok: false });
          const v = await pay.verifyProviderPayment({ providerPaymentId: p.provider }); // статус берём у провайдера, не из тела вебхука
          if (v.status === 'succeeded' && v.amount === p.amount) { applyPayment(p); handled = true; } else if (v.status === 'failed') { if (p.status === 'pending') p.status = 'failed'; handled = true; }
        } else if (ev.providerPayoutId) {
          const po = db.payouts.find(x => x.provider === ev.providerPayoutId); if (!po) return json(404, { ok: false });
          const v = await pay.verifyProviderPayout({ providerPayoutId: po.provider }); applyPayoutStatus(po, v.status); handled = v.status !== 'pending';
        }
        if (handled) { db.events[ev.eventId] = Date.now(); const k = Object.keys(db.events); if (k.length > 2000) k.slice(0, 1000).forEach(x => delete db.events[x]); }
        await save(); json(200, { ok: true });
      } catch (e) { console.error('webhook:', e.message); json(e.status === 400 ? 400 : 500, { ok: false }); }
    });
  }
  const me = who(req);
  if (!me.uid) { if (!lastWarn[me.why] || Date.now() - lastWarn[me.why] > 30000) { lastWarn[me.why] = Date.now(); console.warn('Отказ в доступе (401):', me.why, '— no_init: открыто не через Telegram; bad_hash: BOT_TOKEN от другого бота; no_token: BOT_TOKEN не задан'); } return json(401, { ok: false, why: me.why }); }
  if (db.blocked[me.uid]) return json(403, { ok: false, why: 'blocked' });
  const isA = ADMINS.includes(me.uid), now = Date.now(), hh = hits[me.uid] = (hits[me.uid] || []).filter(t => now - t < 60000); hh.push(now);
  if (hh.length > 120) return json(429, { ok: false, err: 'Слишком много запросов' });
  if (req.method === 'GET' && req.url === '/api/db') return json(200, { db: view(me.uid, isA), admin: isA });
  if (req.method === 'POST' && req.url === '/api/act') {
    let body = ''; req.on('data', c => { body += c; if (body.length > 1e5) req.destroy(); });
    return req.on('end', async () => {
      try { const b = JSON.parse(body), f = Object.prototype.hasOwnProperty.call(A, b.a) ? A[b.a] : null; if (!f) return json(400, { ok: false }); db.names[me.uid] = me.name || db.names[me.uid]; const r = await f(me.uid, b, isA, me.name); await save(); json(200, r); }
      catch (e) { console.error('act:', e.message); json(400, { ok: false }); }
    });
  }
  json(404, { ok: false });
}
const server = http.createServer((req, res) => { try { route(req, res); } catch (e) { console.error('route:', e); try { if (!res.headersSent) res.writeHead(500); res.end(); } catch (x) { /* соединение закрыто */ } } }); // одна ошибка не должна останавливать сервер
server.listen(PORT, () => console.log('Сервер запущен на порту ' + PORT));
async function boot() {
  await store.detect(); await store.acquire(); await store.load(); // ждём, пока старая копия отпустит базу, и читаем данные
  housekeeping(); await save(); ready = true; // сразу записываем перенесённые данные и дневную копию
  console.log('Готово. Хранилище:', store.mode(), '| админов:', ADMINS.length, '| оплата:', PAY_ON, '| мин. ставка:', MIN_RATE);
  setInterval(() => autoTick().catch(e => console.error('autoTick:', e.message)), Number(process.env.AUTO_TICK_MS || 30000));
  setInterval(housekeeping, 36e5);
  regeocode().catch(e => console.error('regeocode:', e.message));
}
boot().catch(e => { console.error('Запуск не удался:', e.message); process.exit(1); });
async function shutdown(sig) { // при остановке: перестаём принимать запросы, дописываем данные, отпускаем базу
  if (closing) return; closing = true; ready = false; console.log(sig + ': сохраняем данные и выходим');
  try { server.close(); await Promise.race([save().then(() => store.release()), new Promise(r => setTimeout(r, 8000))]); } catch (e) { console.error('shutdown:', e.message); }
  process.exit(0);
}
['SIGTERM', 'SIGINT'].forEach(sg => process.on(sg, () => shutdown(sg)));
process.on('unhandledRejection', e => console.error('unhandledRejection:', e));
process.on('uncaughtException', e => { console.error('uncaughtException:', e); shutdown('uncaughtException'); });

/* ===== Бот: на /start присылает кнопку открытия приложения ===== */
async function poll(off = 0) {
  try {
    const r = await api('getUpdates', { timeout: 30, offset: off });
    if (!r.ok) { console.error('getUpdates:', r.description); await new Promise(x => setTimeout(x, 5000)); }
    for (const u of r.result || []) {
      off = u.update_id + 1; const m = u.message, t = (m && m.text) || '';
      if (t.startsWith('/id')) await api('sendMessage', { chat_id: m.chat.id, text: 'Ваш Telegram ID: ' + m.from.id + '\nДобавьте его в переменную ADMIN_IDS на сервере, чтобы получить доступ к админ-разделу.' });
      else if (t.startsWith('/start')) {
        const mo = /^o(\d+)$/.exec(t.split(' ')[1] || ''), o = mo && db.orders.find(x => x.id === Number(mo[1]) && x.status === 'open'), wa = WEBAPP.replace(/\/+$/, '');
        if (o) await api('sendMessage', { chat_id: m.chat.id, text: `Заявка: ${o.short}\n📍 ${o.city}, ${o.address}\n📅 ${o.date || ''} ${o.time || ''}\n💰 ${o.net} ₽ за ${o.hours} ч`, reply_markup: { inline_keyboard: [[{ text: 'Открыть заявку', web_app: { url: wa + '/?o=' + o.id } }]] } });
        else await api('sendMessage', { chat_id: m.chat.id, text: (mo ? 'Эта заявка уже недоступна.\n' : '') + 'Добро пожаловать в ТрудПро! Нажмите кнопку, чтобы открыть приложение. Уведомления будут приходить сюда.', reply_markup: { inline_keyboard: [[{ text: 'Открыть', web_app: { url: WEBAPP } }]] } });
      }
    }
  } catch (e) { console.error('poll:', e.message); await new Promise(x => setTimeout(x, 3000)); }
  setImmediate(() => poll(off));
}
if (BOT && WEBAPP) (async () => {
  try {
    console.log('deleteWebhook:', (await api('deleteWebhook', {})).ok);
    BOT_USER = ((await api('getMe', {})).result || {}).username || ''; console.log('Бот: @' + BOT_USER); // нужен для ссылок «Поделиться» // чтобы не мешал старый вебхук
    const r = await api('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Открыть', web_app: { url: WEBAPP } } }); // кнопка меню всегда ведёт на этот сервер
    console.log('Кнопка меню:', r.ok ? 'указывает на ' + WEBAPP : r.description);
  } catch (e) { console.error('Настройка бота:', e.message); }
  poll();
})(); else console.warn('BOT_TOKEN или WEBAPP_URL не заданы: бот не отвечает на /start, кнопка меню не настроена');
