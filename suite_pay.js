const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { startServer, reporter, draft } = require('./lib'), startFake = require('./fakesb');
module.exports = async function () {
  const { t, done } = reporter('Оплата, продление, возвраты, выплаты (имитация провайдера)'), fake = await startFake(), pf = path.join(os.tmpdir(), 'fakepay-' + crypto.randomBytes(4).toString('hex') + '.json');
  fs.writeFileSync(pf, '{}'); const paid = (k, v) => fs.writeFileSync(pf, JSON.stringify({ ...JSON.parse(fs.readFileSync(pf)), [k]: v }));
  const S = await startServer({ SUPABASE_URL: fake.url, SUPABASE_KEY: 'k', PAYMENTS_ENABLED: 'true', PAYMENT_PROVIDER: 'fake', PAYMENTS_MODULE: path.join(__dirname, 'fakepay.js'), FAKEPAY_FILE: pf });
  const hook = (o, sig = 'secret') => fetch(S.base + '/api/provider/webhook', { method: 'POST', headers: { 'x-sig': sig, 'content-type': 'application/json' }, body: JSON.stringify(o) }).then(r => r.status);
  try {
    let r = await S.act(111, 'pay', { draft: draft({ cid: 'p1' }) }); const id = r.id, pid = r.pid; t('заявка ждёт оплаты', r.ok && pid, r);
    await S.act(222, 'role', { r: 'worker' }); t('рабочий её не видит', !(await S.db(222)).orders.some(o => o.id === id));
    t('чужой не может создать платёж', !(await S.act(222, 'checkout', { pid })).ok); r = await S.act(111, 'checkout', { pid }); t('ссылка на оплату получена', r.ok && /pay\.test/.test(r.url), r);
    t('вебхук с неверной подписью отклонён', (await hook({ eventId: 'e0', providerPaymentId: 'pp_' + pid }, 'bad')) === 400);
    paid('pp_' + pid, 1999); await hook({ eventId: 'e1', providerPaymentId: 'pp_' + pid }); t('неверная сумма не открывает заявку', (await S.db(222)).orders.every(o => o.id !== id));
    paid('pp_' + pid, 2000); t('верная оплата принята', (await hook({ eventId: 'e2', providerPaymentId: 'pp_' + pid })) === 200); await hook({ eventId: 'e2', providerPaymentId: 'pp_' + pid });
    t('заявка опубликована', (await S.db(222)).orders.some(o => o.id === id && o.status === 'open'));
    await S.act(222, 'take', { id }); await S.act(222, 'start', { id }); await S.act(222, 'extend', { id, h: 2 });
    r = await S.act(111, 'ext_answer', { id, wid: 'tg222', ok: true }); t('продление требует оплаты', r.ok && r.pid, r); const xp = r.pid;
    await S.act(111, 'checkout', { pid: xp }); paid('pp_' + xp, 1000); r = await S.act(111, 'check_payment', { pid: xp }); t('доплата подтверждена', r.status === 'succeeded', r);
    const o = (await S.db(111)).orders.find(x => x.id === id); t('продление применено, сумма заявки 3000', o.workers[0].extra === 2 && o.total === 3000, o);
    await S.act(222, 'finish', { id }); t('заказчик подтверждает', (await S.act(111, 'confirm', { id })).ok);
    const w = await S.db(222); t('начислено 2700 (1800 + 900), слова «комиссия» в уведомлениях нет', w.bal.tg222 === 2700 && w.notes.every(n => !/комисс/i.test(n.text)), [w.bal, w.notes.map(n => n.text)]);
    /* тестовая заявка администратора не требует оплаты */
    r = await S.act(999, 'pay', { draft: draft({ short: 'Тест', cid: 'adm' }) }); t('заявка администратора открыта без оплаты', r.ok && r.test && !r.pid, r);
    /* отмена оплаченной заявки заказчиком -> возврат */
    r = await S.act(111, 'pay', { draft: draft({ short: 'Отмена', cid: 'p2' }) }); await S.act(111, 'checkout', { pid: r.pid }); paid('pp_' + r.pid, 2000); await hook({ eventId: 'e3', providerPaymentId: 'pp_' + r.pid });
    t('оплаченную заявку заказчик отменяет', (await S.act(111, 'cancel_own', { id: r.id })).ok); await S.login(); const fin = (await S.admin('GET', 'finance')).j;
    t('возврат попал в список к возврату', fin.refunds.length === 1 && fin.refunds[0].refundDue === 2000, fin.refunds);
    t('администратор отмечает возврат выполненным', (await S.aact('order_refunded', { id: r.id })).ok && (await S.admin('GET', 'finance')).j.refunds.length === 0);
    /* выплаты */
    t('реквизиты принимаются', (await S.act(222, 'payout_details', { phone: '+7 (999) 111-22-33', bankId: 'sber' })).ok); t('вывод создан', (await S.act(222, 'withdraw')).ok);
    const p1 = (await S.db(222)).payouts[0].id; t('рабочий не может выплатить сам', !(await S.act(222, 'payout_release', { id: p1 })).ok); t('администратор выплачивает', (await S.aact('payout_release', { id: p1 })).ok);
    t('повторная выплата невозможна', !(await S.aact('payout_release', { id: p1 })).ok); paid('po_' + p1, 'failed'); await hook({ eventId: 'p1', providerPayoutId: 'po_' + p1 });
    t('сбой выплаты вернул деньги на баланс', (await S.db(222)).bal.tg222 === 2700);
    await S.act(222, 'withdraw'); const p2 = (await S.db(222)).payouts.slice(-1)[0].id; await S.aact('payout_release', { id: p2 }); paid('po_' + p2, 'succeeded'); const pc = await S.aact('payout_check', { id: p2 });
    t('успешная выплата, баланс 0', pc.status === 'paid' && (await S.db(222)).bal.tg222 === 0, pc);
  } finally { await S.stop(); fake.close(); fs.rmSync(pf, { force: true }); }
  return done();
};
