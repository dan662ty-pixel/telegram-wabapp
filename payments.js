// Адаптер платёжного провайдера (по мотивам src/payments.js из присланного проекта).
// Реализуйте методы ТОЛЬКО после письменного подтверждения банка/провайдера, что он поддерживает вашу модель:
// приём полной суммы, удержание до приёмки смены, выплата исполнителям по СБП, комиссия платформы, возвраты и споры.
// Нельзя подменять это личным номером СБП или статичным QR: такой перевод нельзя надёжно подтвердить и автоматизировать.
// Суммы везде в ЦЕЛЫХ РУБЛЯХ (число). Если API провайдера требует "100.00" — форматируйте здесь, на границе.
const crypto = require('crypto');

const enabled = () => process.env.PAYMENTS_ENABLED === 'true' && (process.env.PAYMENT_PROVIDER || 'not_configured') !== 'not_configured';
const notImplemented = () => { const e = new Error('Адаптер платёжного провайдера не реализован'); e.status = 501; throw e; };

// Помощник для провайдеров с HMAC-подписью вебхука: сравнение без утечки по времени.
function hmacOk(rawBody, signatureHex, secret) {
  const a = Buffer.from(crypto.createHmac('sha256', secret).update(rawBody).digest('hex'), 'hex'), b = Buffer.from(String(signatureHex || ''), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  enabled, hmacOk,

  // Создать платёж на ПОЛНУЮ сумму. Сумму и описание сервер берёт из своей базы, не из браузера.
  // Вернуть: { providerPaymentId: 'строка', confirmationUrl: 'https://...' }
  async createCustomerCheckout({ paymentId, amount, description, idempotencyKey }) { notImplemented(); },

  // Запросить состояние платежа у провайдера (сервер -> сервер). Никогда не верить редиректу из браузера или телу вебхука.
  // Вернуть: { status: 'succeeded' | 'pending' | 'failed', amount: <целые рубли> }
  async verifyProviderPayment({ providerPaymentId }) { notImplemented(); },

  // Создать выплату исполнителю по СБП (провайдер должен поддерживать выплаты физлицам от платформы).
  // idempotencyKey обязателен: повторный вызов с тем же ключом не должен создавать вторую выплату.
  // Вернуть: { providerPayoutId: 'строка' }
  async createWorkerPayout({ payoutId, amount, phone, bankId, idempotencyKey }) { notImplemented(); },

  // Статус выплаты у провайдера. Вернуть: { status: 'succeeded' | 'pending' | 'failed' }
  async verifyProviderPayout({ providerPayoutId }) { notImplemented(); },

  // Проверить подпись вебхука (PROVIDER_WEBHOOK_SECRET) и разобрать его. При неверной подписи:
  //   const e = new Error('bad signature'); e.status = 400; throw e;
  // Вернуть: { eventId, providerPaymentId } для платежа или { eventId, providerPayoutId } для выплаты.
  parseWebhook(headers, rawBody) { notImplemented(); }
};
