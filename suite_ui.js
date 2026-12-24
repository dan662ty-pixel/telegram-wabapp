const fs = require('fs'), vm = require('vm'), path = require('path');
const { startServer, reporter, draft } = require('./lib'), startFake = require('./fakesb');
function render(html, db, role, uid) { // выполняет страницу приложения и перебирает все экраны на данных сервера
  const script = html.match(/<script>\n([\s\S]*)<\/script>\n<\/body>/)[1].replace(/\nrender\(\); sync\(\)[\s\S]*?\n}\);\n/, '\n');
  const els = {}, el = k => els[k] || (els[k] = { innerHTML: '', textContent: '', classList: { add() {}, remove() {} }, value: '' });
  const ctx = { document: { querySelector: s => el(s), querySelectorAll: () => [], addEventListener() {}, createElement: () => ({}), body: {} }, sessionStorage: { uid }, localStorage: { getItem: () => '', setItem() {} }, location: { search: '', hash: '', origin: 'x' }, navigator: {}, alert() {}, confirm: () => true, setInterval() {}, setTimeout, clearTimeout() {}, console, Math, Date, JSON, Object, Array, Set, Promise, Number, String, URLSearchParams, URL, encodeURIComponent, fetch: async () => ({ ok: true, json: async () => ({}) }), window: { scrollTo() {}, addEventListener() {} } };
  vm.createContext(ctx); vm.runInContext(script + '\n' + fs.readFileSync(path.join(__dirname, 'ui_inject.js'), 'utf8').replace('__DB__', JSON.stringify(db)).replace('__ROLE__', JSON.stringify(role)), ctx);
  return ctx.RESULT;
}
module.exports = async function () {
  const { t, done } = reporter('Экраны приложения на настоящих данных сервера'), fake = await startFake(), S = await startServer({ SUPABASE_URL: fake.url, SUPABASE_KEY: 'k' });
  try {
    const mk = async (short, extra = {}) => (await S.act(111, 'pay', { draft: draft({ short, cid: short, ...extra }) })).id;
    await mk('Открытая', { need: 2 }); const w = await mk('В работе'); await S.act(222, 'role', { r: 'worker' }); await S.act(222, 'take', { id: w }); await S.act(222, 'start', { id: w }); await S.act(222, 'extend', { id: w, h: 2 });
    const d = await mk('Готовая'); await S.act(333, 'take', { id: d }); await S.act(333, 'start', { id: d }); await S.act(333, 'finish', { id: d }); await S.act(111, 'confirm', { id: d }); await S.act(111, 'fav', { w: 'tg333' });
    await S.act(111, 'cancel_own', { id: await mk('Отменённая') }); await S.act(444, 'role', { r: 'worker' }); await S.act(444, 'loc', { city: 'Москва' }); await S.act(999, 'pay', { draft: draft({ short: 'Тестовая админа', cid: 'adm' }) });
    const html = await (await fetch(S.base + '/')).text();
    for (const [id, role, name] of [[111, 'customer', 'заказчик'], [222, 'worker', 'рабочий на смене'], [333, 'worker', 'рабочий с выполненной сменой'], [444, 'worker', 'посторонний рабочий'], [999, 'customer', 'администратор']]) {
      const db = await S.db(id), r = render(html, db, role, 'tg' + id); t(`${name}: ${r.n} экранов без «undefined» и ошибок`, r.n >= 20 && r.bad === 0, r.out.slice(0, 3));
      if (id === 444) t('посторонний видит свою сумму в час, но не ставку заказчика', /450 ₽\/ч/.test(r.wOrder) && !/500 ₽\/ч/.test(r.wOrder) && !/комисси/i.test(r.wOrder), r.wOrder.slice(0, 300));
    }
  } finally { await S.stop(); fake.close(); }
  return done();
};
