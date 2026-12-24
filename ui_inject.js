DB = __DB__; role = __ROLE__; PAYS = null;
let bad = 0, n = 0; const out = [], ids = DB.orders.map(o => o.id);
const pages = role === 'worker' ? [['home'], ['list'], ['map'], ['profile'], ['w-shifts'], ['notes'], ['chat'], ['w-pay'], ...ids.flatMap(i => [['w-order', i], ['w-shift', i]])] : [['home'], ['list'], ['fav'], ['profile'], ['notes'], ['chat'], ['c-form'], ...ids.map(i => ['c-order', i])]; // экраны, доступные роли
for (const sb of ['new', 'near', 'price']) for (const [p, id] of pages) {
  sortBy = sb; v = { p, id };
  try { const h = P[p](load()); n++; if (/undefined|NaN|\[object/.test(h)) { bad++; out.push(role + ':' + p + ':' + id + ' ' + (h.match(/.{0,40}(undefined|NaN|\[object).{0,30}/) || [''])[0]); } }
  catch (e) { bad++; out.push(role + ':' + p + ':' + id + ' ОШИБКА ' + e.message); }
}
RESULT = { n, bad, out, wOrder: (() => { v = { p: 'w-order', id: ids[0] }; return P['w-order'](load()); })() };
