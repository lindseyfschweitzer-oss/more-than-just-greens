import { createServer } from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const localSettings = readLocalSettings();
const capacity = 8;
const classFile = process.env.CLASS_CSV_FILE || join(root, 'dishes_by_cooking_date.csv');
const menuFile = process.env.MENU_CSV_FILE || join(root, 'dishes_by_pickup_date.csv');
const localBookingsPath = localSettings.get('BOOKINGS_DATA_FILE');
const dataFile = (process.env.BOOKINGS_DATA_FILE ?? (localBookingsPath && resolve(root, localBookingsPath))) ||
  join(process.env.HOME || root, 'data', 'class-bookings.json');
const port = Number(process.env.PORT || 3000);
const baseUrl = (process.env.PUBLIC_BASE_URL ?? localSettings.get('PUBLIC_BASE_URL'))?.replace(/\/$/, '');
const stripeKey = process.env.STRIPE_SECRET_KEY ?? localSettings.get('STRIPE_SECRET_KEY') ?? '';
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET ?? localSettings.get('STRIPE_WEBHOOK_SECRET') ?? '';
const checkoutReady = Boolean(baseUrl && /^(sk|rk)_(test|live)_\S+$/.test(stripeKey) && /^whsec_\S+$/.test(webhookSecret));
const pickupWindows = [
  { label: '10:00 AM – 10:30 AM', end: 630 },
  { label: '10:30 AM – 11:00 AM', end: 660 },
  { label: '11:00 AM – 11:30 AM', end: 690 },
  { label: '11:30 AM – 12:00 PM', end: 720 },
];
const checkoutDurationSeconds = 31 * 60;

function readLocalSettings() {
  const settings = new Map();
  const path = join(root, '.env');
  if (!existsSync(path)) return settings;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    const [, name, value] = match;
    settings.set(name, value.replace(/^(["'])(.*)\1$/, '$2'));
  }
  return settings;
}

function newYorkTime() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const { year, month, day, hour, minute } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { date: `${year}-${month}-${day}`, minute: Number(hour) * 60 + Number(minute) };
}

function dateKey(value) {
  const [month, day, year] = value.split('/');
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

function parseCSVRow(line) {
  const columns = [];
  let value = '';
  let quoted = false;
  for (const character of line) {
    if (character === '"') quoted = !quoted;
    else if (character === ',' && !quoted) {
      columns.push(value.trim());
      value = '';
    } else value += character;
  }
  columns.push(value.trim());
  return columns;
}

function classRows() {
  return readFileSync(classFile, 'utf8').trim()
    .split(/\r?\n/).slice(1).map(parseCSVRow)
    .filter((row) => row[0] && row[1])
    .map((row) => {
      const date = new Date(row[0]);
      return {
        id: `${row[0]}|${row[1]}`,
        title: row[1],
        dateValue: dateKey(row[0]),
        date: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        time: 'Cooking workshop',
        price: Number((row[4] || '0').replace(/[$,]/g, '')),
        desc: row[2],
      };
    });
}

function selectedClasses() {
  const rows = classRows();
  const dates = [...new Set(rows.map((item) => item.dateValue))].sort();
  const { date: today } = newYorkTime();
  const selected = dates.find((date) => date >= today) || dates.at(-1);
  return rows.filter((item) => item.dateValue === selected);
}

function readBookings() {
  if (!existsSync(dataFile)) return [];
  const data = JSON.parse(readFileSync(dataFile, 'utf8'));
  if (!Array.isArray(data)) throw new Error('Booking store is invalid');
  return data;
}

function saveBookings(bookings) {
  mkdirSync(dirname(dataFile), { recursive: true });
  const temp = `${dataFile}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(bookings, null, 2), { mode: 0o600 });
  renameSync(temp, dataFile);
}

function remainingSeats(classId, bookings = readBookings()) {
  const taken = bookings.filter((booking) => booking.classId === classId &&
    ['pending', 'paid'].includes(booking.status))
    .reduce((sum, booking) => sum + booking.guests, 0);
  return Math.max(0, capacity - taken);
}

function publicClasses() {
  const bookings = readBookings();
  const { date: today } = newYorkTime();
  return selectedClasses().map((item) => ({
    ...item,
    spotsRemaining: remainingSeats(item.id, bookings),
    bookable: checkoutReady && item.dateValue >= today && item.price > 0 && remainingSeats(item.id, bookings) > 0,
  }));
}

function pickupMenu(bookings = readBookings()) {
  const dishes = readFileSync(menuFile, 'utf8').trim().split(/\r?\n/).slice(1).map(parseCSVRow)
    .filter(([date, name]) => date && name && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(date))
    .map(([date, name, description, allergens, total, price, sold]) => ({
      id: `${date}|${name}`, date, name, description, allergens,
      price: Number((price || '').replace(/[$,]/g, '')),
      stock: Number(total || 0) - Number(sold || 0),
    }));
  const date = dishes.map((dish) => dish.date).sort((a, b) => dateKey(b).localeCompare(dateKey(a)))[0];
  const today = newYorkTime();
  const menuDate = date ? dateKey(date) : '';
  const pickupTimes = pickupWindows.filter(({ end }) => menuDate > today.date ||
    (menuDate === today.date && end > today.minute + checkoutDurationSeconds / 60)).map(({ label }) => label);
  const reserved = new Map();
  for (const booking of bookings) {
    if (!booking.items || !['pending', 'paid'].includes(booking.status)) continue;
    for (const { id, quantity } of booking.items) reserved.set(id, (reserved.get(id) || 0) + quantity);
  }
  return {
    date,
    checkoutReady,
    orderable: checkoutReady && pickupTimes.length > 0,
    pickupTimes,
    dishes: dishes.filter((dish) => dish.date === date).map(({ stock, ...dish }) => ({
      ...dish,
      available: Number.isSafeInteger(stock) && Number.isFinite(dish.price) && dish.price > 0
        ? Math.max(0, stock - (reserved.get(dish.id) || 0)) : 0,
    })),
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64_000) throw new Error('Request is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function verifyStripeSignature(raw, header) {
  const parts = (header || '').split(',').map((part) => part.trim().split('=', 2));
  const timestamp = Number(parts.find(([key]) => key === 't')?.[1]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const expected = createHmac('sha256', webhookSecret).update(`${timestamp}.`).update(raw).digest();
  return parts.some(([key, value]) => key === 'v1' && /^[a-f0-9]{64}$/i.test(value) &&
    timingSafeEqual(Buffer.from(value, 'hex'), expected));
}

async function createCheckout(req, res) {
  if (!checkoutReady) return sendJson(res, 503, { error: 'Class payments are not configured yet.' });
  let input;
  try { input = JSON.parse((await readBody(req)).toString()) || {}; }
  catch { return sendJson(res, 400, { error: 'Invalid booking details.' }); }
  const item = selectedClasses().find((entry) => entry.id === input.classId);
  const guests = Number(input.guests);
  const name = String(input.name || '').trim();
  const email = String(input.email || '').trim();
  const phone = String(input.phone || '').trim();
  const dietary = String(input.dietary || '').trim();
  if (!item || item.dateValue < newYorkTime().date ||
      !Number.isInteger(guests) || guests < 1 || guests > capacity ||
      !name || name.length > 120 || !/^\S+@\S+\.\S+$/.test(email) || email.length > 254 ||
      !phone || phone.length > 40 || dietary.length > 500 || !Number.isFinite(item.price) || item.price <= 0) {
    return sendJson(res, 400, { error: 'Choose an available class and enter valid booking details.' });
  }

  // Reserve seats before the network call so simultaneous visitors cannot exceed eight.
  const bookings = readBookings();
  if (remainingSeats(item.id, bookings) < guests) {
    return sendJson(res, 409, { error: 'There are not enough spots left for this class.' });
  }
  const booking = {
    id: randomUUID(), classId: item.id, guests, name, email, phone, dietary,
    amountCents: Math.round(item.price * 100) * guests,
  };
  return startStripeCheckout(res, bookings, booking, [{
    name: `${item.title} — ${item.date}`, unitAmount: Math.round(item.price * 100), quantity: guests,
  }], {
    customer_email: email,
    success_url: `${baseUrl}/?class_checkout=success&session_id={CHECKOUT_SESSION_ID}#classes`,
    cancel_url: `${baseUrl}/?class_checkout=cancelled#classes`,
  });
}

async function createPickupCheckout(req, res) {
  if (!checkoutReady) return sendJson(res, 503, { error: 'Lunch payments are not configured yet.' });
  let input;
  try { input = JSON.parse((await readBody(req)).toString()) || {}; }
  catch { return sendJson(res, 400, { error: 'Invalid pickup order.' }); }
  const bookings = readBookings();
  const menu = pickupMenu(bookings);
  const { items, pickupTime, note = '' } = input;
  if (!menu.orderable || input.pickupDate !== menu.date) {
    return sendJson(res, 409, { error: 'This menu is closed for pickup orders.' });
  }
  if (!menu.pickupTimes.includes(pickupTime) || typeof note !== 'string' || note.length > 500 ||
      !Array.isArray(items) || !items.length || items.length > Math.min(menu.dishes.length, 100) ||
      items.some((item) => typeof item?.id !== 'string' || !Number.isSafeInteger(item.quantity) || item.quantity < 1) ||
      new Set(items.map(({ id }) => id)).size !== items.length) {
    return sendJson(res, 400, { error: 'Choose a pickup time and enter valid quantities.' });
  }
  const orderItems = [];
  for (const { id, quantity } of items) {
    const dish = menu.dishes.find((entry) => entry.id === id);
    if (!dish || quantity > dish.available) {
      return sendJson(res, 409, { error: 'Some items are no longer available in that quantity. Please review your bag.' });
    }
    orderItems.push({ id, name: dish.name, unitAmount: Math.round(dish.price * 100), quantity });
  }
  const booking = {
    id: randomUUID(), items: orderItems, pickupDate: menu.date, pickupTime, note: note.trim(),
    amountCents: orderItems.reduce((sum, { unitAmount, quantity }) => sum + unitAmount * quantity, 0),
  };
  return startStripeCheckout(res, bookings, booking, orderItems, {
    success_url: `${baseUrl}/?pickup_checkout=success&session_id={CHECKOUT_SESSION_ID}#cart`,
    cancel_url: `${baseUrl}/?pickup_checkout=cancelled&order_id=${booking.id}#cart`,
    'metadata[pickup_date]': menu.date,
    'metadata[pickup_time]': pickupTime,
    'payment_intent_data[metadata][booking_id]': booking.id,
    'payment_intent_data[metadata][pickup_date]': menu.date,
    'payment_intent_data[metadata][pickup_time]': pickupTime,
    'custom_text[submit][message]': `Pickup on ${menu.date}, ${pickupTime}.`,
  });
}

async function startStripeCheckout(res, bookings, booking, items, fields) {
  bookings.push({ ...booking, status: 'pending', sessionId: null, createdAt: new Date().toISOString() });
  saveBookings(bookings);

  try {
    const form = new URLSearchParams({
      mode: 'payment',
      'payment_method_types[0]': 'card',
      'adaptive_pricing[enabled]': 'false',
      'metadata[booking_id]': booking.id,
      expires_at: String(Math.floor(Date.now() / 1000) + checkoutDurationSeconds),
      ...fields,
    });
    items.forEach(({ name, unitAmount, quantity }, index) => {
      const line = `line_items[${index}]`;
      form.set(`${line}[price_data][currency]`, 'usd');
      form.set(`${line}[price_data][unit_amount]`, unitAmount);
      form.set(`${line}[price_data][product_data][name]`, name);
      form.set(`${line}[quantity]`, quantity);
    });
    const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${stripeKey}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': booking.id },
      body: form,
      signal: AbortSignal.timeout(15000),
    });
    const session = await response.json();
    if (!response.ok || !session.id || !session.url) throw new Error(`Stripe session creation failed (HTTP ${response.status})`);
    const latest = readBookings();
    const pending = latest.find((entry) => entry.id === booking.id);
    if (pending) {
      pending.sessionId = session.id;
      saveBookings(latest);
    }
    return sendJson(res, 200, { url: session.url });
  } catch (error) {
    const latest = readBookings();
    const pending = latest.find((entry) => entry.id === booking.id);
    if (pending && pending.status === 'pending' && !pending.sessionId) {
      pending.status = 'failed';
      saveBookings(latest);
    }
    console.error('Checkout error:', error);
    return sendJson(res, 502, { error: 'Could not start secure checkout. Please try again.' });
  }
}

async function cancelPickupCheckout(req, res) {
  if (!checkoutReady) return sendJson(res, 503, { error: 'Lunch payments are not configured yet.' });
  let input;
  try { input = JSON.parse((await readBody(req)).toString()); }
  catch { return sendJson(res, 400, { error: 'Invalid pickup order.' }); }
  const booking = readBookings().find(({ id, items }) => items && id === input?.orderId);
  if (!booking?.sessionId) return sendJson(res, 404, { error: 'Pickup checkout not found.' });
  if (booking.status !== 'pending') return sendJson(res, 200, { status: booking.status });
  const endpoint = `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(booking.sessionId)}`;
  try {
    const options = { headers: { Authorization: `Bearer ${stripeKey}` }, signal: AbortSignal.timeout(15000) };
    let response = await fetch(`${endpoint}/expire`, { ...options, method: 'POST' });
    if (!response.ok) response = await fetch(endpoint, options);
    if (!response.ok) throw new Error(`Stripe session lookup failed (HTTP ${response.status})`);
    const session = await response.json();
    const status = updateCheckoutStatus(session, session.status === 'expired'
      ? 'checkout.session.expired' : 'checkout.session.completed');
    return sendJson(res, 200, { status });
  } catch (error) {
    console.error('Pickup cancellation error:', error);
    return sendJson(res, 502, { error: 'Could not check the status of your pickup order.' });
  }
}

function updateCheckoutStatus(session, eventType) {
  const bookingId = session?.metadata?.booking_id;
  if (!bookingId) return 'unknown';
  const bookings = readBookings();
  const booking = bookings.find((entry) => entry.id === bookingId);
  if (!booking || (booking.sessionId && booking.sessionId !== session.id)) return 'unknown';
  if (eventType === 'checkout.session.completed' && session.payment_status === 'paid' &&
      session.amount_total === booking.amountCents && session.currency === 'usd' && booking.status !== 'paid') {
    booking.status = 'paid';
    booking.sessionId = session.id;
    booking.paidAt = new Date().toISOString();
    if (booking.items) booking.email = session.customer_details?.email || session.customer_email;
    saveBookings(bookings);
  } else if (eventType === 'checkout.session.expired' && booking.status === 'pending') {
    booking.status = 'expired';
    booking.sessionId = session.id;
    saveBookings(bookings);
  }
  return booking.status;
}

async function stripeWebhook(req, res) {
  if (!webhookSecret) return sendJson(res, 503, { error: 'Webhook is not configured.' });
  const raw = await readBody(req);
  if (!verifyStripeSignature(raw, req.headers['stripe-signature'])) {
    return sendJson(res, 400, { error: 'Invalid webhook signature.' });
  }
  const event = JSON.parse(raw.toString());
  if (['checkout.session.completed', 'checkout.session.expired'].includes(event.type)) {
    updateCheckoutStatus(event.data?.object, event.type);
  }
  sendJson(res, 200, { received: true });
}

function serveFile(pathname, res) {
  const file = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!/^(index\.html|app\.js|styles\.css|dishes_by_(cooking|pickup)_date\.csv|images\/[A-Za-z0-9._-]+)$/.test(file)) {
    res.writeHead(404); res.end(); return;
  }
  const fullPath = resolve(root, file);
  if (!existsSync(fullPath)) { res.writeHead(404); res.end(); return; }
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.csv': 'text/csv', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' }[extname(fullPath).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8` });
  res.end(readFileSync(fullPath));
}

export const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/api/classes') {
      return sendJson(res, 200, { classes: publicClasses(), checkoutReady, capacity });
    }
    if (req.method === 'GET' && url.pathname === '/api/pickup-menu') {
      return sendJson(res, 200, pickupMenu());
    }
    if (req.method === 'GET' && url.pathname === '/api/booking-status') {
      const sessionId = url.searchParams.get('session_id');
      if (!sessionId?.startsWith('cs_')) return sendJson(res, 400, { error: 'Invalid session.' });
      const booking = readBookings().find((entry) => entry.sessionId === sessionId);
      return sendJson(res, 200, { status: booking?.status || 'unknown' });
    }
    if (req.method === 'POST' && url.pathname === '/api/class-checkout') return await createCheckout(req, res);
    if (req.method === 'POST' && url.pathname === '/api/pickup-checkout') return await createPickupCheckout(req, res);
    if (req.method === 'POST' && url.pathname === '/api/pickup-checkout/cancel') return await cancelPickupCheckout(req, res);
    if (req.method === 'POST' && url.pathname === '/api/stripe-webhook') return await stripeWebhook(req, res);
    if (req.method === 'GET') return serveFile(url.pathname, res);
    sendJson(res, 405, { error: 'Method not allowed.' });
  } catch (error) {
    console.error('Server error:', error);
    sendJson(res, 500, { error: 'Something went wrong. Please try again.' });
  }
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(port, () => {
    console.log(`More Than Just Greens running on port ${port}`);
    console.log(checkoutReady
      ? `Stripe Checkout configured in ${stripeKey.split('_')[1]} mode.`
      : 'Stripe Checkout disabled. Set PUBLIC_BASE_URL, STRIPE_SECRET_KEY, and STRIPE_WEBHOOK_SECRET.');
  });
}
