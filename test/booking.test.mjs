import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Stripe checkout holds inventory and confirms class bookings and pickup orders', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'greens-booking-'));
  const dataFile = join(folder, 'bookings.json');
  const classFile = join(folder, 'classes.csv');
  const menuFile = join(folder, 'menu.csv');
  const date = new Date();
  date.setDate(date.getDate() + 10);
  const classDate = `${date.getMonth() + 1}/${date.getDate()}/${date.getFullYear()}`;
  writeFileSync(classFile, `Date,Dish,Description,Quantity,Price,Sold\n${classDate},Cooking Class,Learn to cook,8,$25.00,0\n`);
  const menuHeader = 'Date,Dish,Description,Allergens,Quantity,Price,Sold\n';
  const menuRow = `${classDate},Harvest Bowl,"Fresh vegetables, grains",Sesame,5,$18.50,1\n`;
  writeFileSync(menuFile, menuHeader + menuRow);
  Object.assign(process.env, {
    BOOKINGS_DATA_FILE: dataFile,
    CLASS_CSV_FILE: classFile,
    MENU_CSV_FILE: menuFile,
    PUBLIC_BASE_URL: 'http://localhost:3000',
    STRIPE_SECRET_KEY: 'sk_test_mock',
    STRIPE_WEBHOOK_SECRET: 'whsec_mock',
  });
  const originalFetch = globalThis.fetch;
  let sessionNumber = 0;
  const sessions = new Map();
  let pickupForm;
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith('https://api.stripe.com/')) {
      assert.equal(options.method, 'POST');
      if (String(url).endsWith('/expire')) {
        const id = String(url).split('/').at(-2);
        return Response.json({ id, status: 'expired', metadata: sessions.get(id) });
      }
      sessionNumber += 1;
      const id = `cs_test_${sessionNumber}`;
      sessions.set(id, { booking_id: options.body.get('metadata[booking_id]') });
      if (options.body.get('metadata[pickup_date]')) pickupForm = options.body;
      return Response.json({
        id,
        url: `https://checkout.stripe.com/test/${sessionNumber}`,
      });
    }
    return originalFetch(url, options);
  };
  const { server } = await import('../server.mjs');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function checkout(guests) {
    const response = await originalFetch(`${base}/api/class-checkout`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ classId: `${classDate}|Cooking Class`, guests,
        name: 'Test Guest', email: 'guest@example.com', phone: '555-0100' }),
    });
    return { status: response.status, body: await response.json() };
  }

  async function sendWebhook(type, booking, sessionId, paymentStatus = 'unpaid', currency = 'usd') {
    const payload = JSON.stringify({ type, data: { object: {
      id: sessionId, metadata: { booking_id: booking.id },
      amount_total: booking.amountCents, payment_status: paymentStatus, currency,
      customer_details: { email: 'pickup@example.com' },
    } } });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', 'whsec_mock').update(`${timestamp}.${payload}`).digest('hex');
    return originalFetch(`${base}/api/stripe-webhook`, {
      method: 'POST', headers: { 'Stripe-Signature': `t=${timestamp},v1=${signature},v1=${'0'.repeat(64)}` }, body: payload,
    });
  }

  try {
    const classes = await (await originalFetch(`${base}/api/classes`)).json();
    assert.equal(classes.classes[0].spotsRemaining, 8);
    assert.equal(classes.classes[0].bookable, true);
    assert.equal((await checkout(5)).status, 200);
    assert.equal((await checkout(4)).status, 409);
    assert.equal((await checkout(3)).status, 200);
    assert.equal((await checkout(1)).status, 409);
    const bookings = JSON.parse(readFileSync(dataFile, 'utf8'));
    assert.equal(bookings.length, 2);
    assert.equal((await (await originalFetch(`${base}/api/classes`)).json()).classes[0].spotsRemaining, 0);

    const invalid = await originalFetch(`${base}/api/stripe-webhook`, {
      method: 'POST', headers: { 'Stripe-Signature': 't=1,v1=bad' }, body: '{}',
    });
    assert.equal(invalid.status, 400);
    assert.equal((await sendWebhook('checkout.session.completed', bookings[0], 'cs_test_1', 'paid')).status, 200);
    assert.equal((await sendWebhook('checkout.session.expired', bookings[1], 'cs_test_2')).status, 200);
    assert.equal((await (await originalFetch(`${base}/api/classes`)).json()).classes[0].spotsRemaining, 3);
    assert.equal((await checkout(3)).status, 200);
    const status = await (await originalFetch(`${base}/api/booking-status?session_id=cs_test_1`)).json();
    assert.equal(status.status, 'paid');

    const fetchMenu = async () => (await originalFetch(`${base}/api/pickup-menu`)).json();
    const menu = await fetchMenu();
    assert.equal(menu.orderable, true);
    assert.equal(menu.dishes[0].available, 4);
    const pickupTime = menu.pickupTimes[0];
    const pickupCheckout = (quantity, fields = {}) => originalFetch(`${base}/api/pickup-checkout`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        items: [{ id: menu.dishes[0].id, quantity, unitAmount: 1 }],
        pickupDate: classDate, pickupTime, note: 'Dressing on the side', ...fields,
      }),
    });
    assert.equal((await pickupCheckout(1, { pickupTime: 'Midnight' })).status, 400);
    assert.equal((await pickupCheckout(1, { pickupDate: '10/10/2020' })).status, 409);
    const competing = await Promise.all([pickupCheckout(4), pickupCheckout(4)]);
    assert.deepEqual(competing.map(({ status }) => status).sort(), [200, 409]);
    assert.equal(pickupForm.get('line_items[0][price_data][unit_amount]'), '1850');
    assert.equal(pickupForm.get('line_items[0][quantity]'), '4');
    assert.equal(pickupForm.get('metadata[pickup_time]'), pickupTime);
    assert.equal((await fetchMenu()).dishes[0].available, 0);

    const cancelledOrderId = pickupForm.get('metadata[booking_id]');
    const cancelled = await originalFetch(`${base}/api/pickup-checkout/cancel`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: cancelledOrderId }),
    });
    assert.equal((await cancelled.json()).status, 'expired');
    assert.equal((await fetchMenu()).dishes[0].available, 4);

    assert.equal((await pickupCheckout(2)).status, 200);
    const orderId = pickupForm.get('metadata[booking_id]');
    const readOrder = () => JSON.parse(readFileSync(dataFile, 'utf8')).find(({ id }) => id === orderId);
    const order = readOrder();
    assert.equal(order.amountCents, 3700);
    assert.equal(order.note, 'Dressing on the side');
    await sendWebhook('checkout.session.completed', order, order.sessionId, 'paid', 'eur');
    assert.equal(readOrder().status, 'pending');
    await sendWebhook('checkout.session.completed', order, order.sessionId, 'paid');
    const paidOrder = readOrder();
    assert.equal(paidOrder.status, 'paid');
    assert.equal(paidOrder.email, 'pickup@example.com');
    await sendWebhook('checkout.session.expired', order, order.sessionId);
    await sendWebhook('checkout.session.completed', order, order.sessionId, 'paid');
    assert.deepEqual(readOrder(), paidOrder);
    assert.equal((await fetchMenu()).dishes[0].available, 2);

    writeFileSync(menuFile, menuHeader + menuRow.replace(classDate, '10/10/2020'));
    assert.equal((await fetchMenu()).orderable, false);
    assert.equal((await pickupCheckout(1, { pickupDate: '10/10/2020' })).status, 409);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    globalThis.fetch = originalFetch;
    rmSync(folder, { recursive: true, force: true });
  }
});
