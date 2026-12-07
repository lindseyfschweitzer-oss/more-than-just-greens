const state = {
  route: location.hash.slice(1) || 'home',
  dishes: [],
  classes: [],
  bookingReady: false,
  pickupMenu: null,
  pickupCheckoutPending: false,
  cart: {},
};

const genericDishImage = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 360"><rect width="500" height="360" fill="#e5e5e5"/><g fill="none" stroke="#8f8f8f" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"><path d="M150 190h200l-18 78H168z"/><path d="M130 190h240M180 268h140M250 112v78M250 112c0-35 38-52 63-28"/></g><circle cx="250" cy="88" r="10" fill="#8f8f8f"/></svg>',
)}`;

// Return a CSV row as an array while respecting commas inside quoted values.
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

// Parse the shared CSV format into rows that can be mapped for each data source.
function parseCSV(text) {
  const lines = text.trim().split(/\r?\n/);
  return lines.slice(1).map(parseCSVRow);
}

// Convert a cooking-class CSV into the fields used by the class cards.
function parseClassCSV(text) {
  return parseCSV(text).map((columns) => ({
    date: columns[0],
    name: columns[1],
    description: columns[2],
    price: Number((columns[4] || '0').replace(/[$,]/g, '')),
  }));
}

// Convert a pickup-menu CSV into dish and inventory data.
function parseMenuCSV(text) {
  return parseCSV(text).map((columns) => {
    const total = Number(columns[4] || 0);
    const sold = Number(columns[6] || 0);

    return {
      date: columns[0],
      name: columns[1],
      description: columns[2],
      allergens: columns[3],
      total,
      sold,
      available: Math.max(0, total - sold),
      price: Number((columns[5] || '0').replace(/[$,]/g, '')),
    };
  });
}

// Pick the next available date, or the final date when all dates have passed.
function getActiveDate(items) {
  const dates = [...new Set(items.map((item) => item.date))].sort(
    (a, b) => new Date(a) - new Date(b),
  );
  return dates.find((date) => new Date(date) >= new Date()) || dates.at(-1);
}

// Always use the newest pickup date in the menu file, regardless of today's date.
function getLatestDate(items) {
  return [...new Set(items.map((item) => item.date))]
    .sort((a, b) => new Date(b) - new Date(a))[0];
}

// Move the single-page app to a route and update navigation state.
function go(route) {
  state.route = route;
  document.querySelectorAll('.page').forEach((page) => {
    page.hidden = page.id !== route;
  });
  document.querySelectorAll('[data-route]').forEach((link) => {
    link.classList.toggle('active', link.dataset.route === route);
  });
  if (route === 'cart') renderCartScreen();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// Prefer underscores between words and keep existing hyphenated photos working.
async function findDishImage(name) {
  const dishName = String(name || '').trim().toLowerCase();
  const filenames = new Set([dishName.replace(/\s+/g, '_'), dishName.replace(/\s+/g, '-')]);

  for (const filename of filenames) {
    for (const extension of ['jpg', 'jpeg', 'png']) {
      const path = `images/${encodeURIComponent(filename)}.${extension}`;
      const loaded = await new Promise((resolve) => {
        const image = new Image();
        image.onload = () => resolve(true);
        image.onerror = () => resolve(false);
        image.src = path;
      });
      if (loaded) return path;
    }
  }

  return genericDishImage;
}

// Load and render the next scheduled cooking class.
async function loadClasses() {
  try {
    if (location.protocol === 'file:') throw new Error('No booking server in file preview');
    const response = await fetch('/api/classes', { cache: 'no-store' });
    if (!response.ok) throw new Error('Booking server unavailable');
    const result = await response.json();
    state.classes = result.classes;
    state.bookingReady = result.checkoutReady;
  } catch {
    const response = await fetch('dishes_by_cooking_date.csv');
    const rows = parseClassCSV(await response.text());
    const date = getActiveDate(rows);
    state.classes = rows.filter((item) => item.date === date).map((item) => ({
      id: `${item.date}|${item.name}`,
      title: item.name,
      dateValue: new Date(item.date).toISOString().slice(0, 10),
      date: new Date(item.date).toLocaleDateString('en-US', {
        month: 'short', day: 'numeric', year: 'numeric',
      }),
      time: 'Cooking workshop', price: item.price, desc: item.description,
      spotsRemaining: 8, bookable: false,
    }));
    state.bookingReady = false;
  }
  renderClasses();
}

// Render class cards, their images, and the booking dropdown.
function renderClasses() {
  const classList = document.querySelector('#class-list');
  const classSelect = document.querySelector('#class-select');

  classList.innerHTML = state.classes.map((item, index) => `
    <article class="class-card">
      <button class="class-card-button" type="button" data-class-index="${index}" aria-label="View details for ${item.title}">
        <div class="class-photo"></div>
        <div class="card-content">
          <h3>${item.title}</h3>
          <p>${item.desc}</p>
          <div class="class-meta">
            <span><strong class="price">$${item.price}</strong><br>◷ ${item.date}<br>◷ ${item.time}</span>
          <span>${item.spotsRemaining === 0 ? 'Sold out' : `${item.spotsRemaining} of 8 spots left`}</span>
          </div>
        </div>
      </button>
    </article>`).join('');

  state.classes.forEach((item, index) => {
    findDishImage(item.title).then((image) => {
      const photo = document.querySelectorAll('#class-list .class-photo')[index];
      if (photo) photo.style.backgroundImage = `url('${image}')`;
    });
  });
  classSelect.innerHTML = state.classes
    .map((item, index) => `<option value="${index}">${item.title} — ${item.date}</option>`).join('');
  updateBookingForm();
}

function updateBookingForm() {
  const item = state.classes[Number(document.querySelector('#class-select').value)];
  const guests = document.querySelector('#class-guests');
  const previous = Number(guests.value) || 1;
  const remaining = Math.min(8, item?.spotsRemaining || 0);
  guests.innerHTML = Array.from({ length: remaining }, (_, index) =>
    `<option value="${index + 1}">${index + 1}</option>`).join('');
  if (remaining) guests.value = String(Math.min(previous, remaining));
  document.querySelector('#class-date').value = item?.dateValue || '';
  document.querySelector('#class-total').textContent = item && remaining
    ? `$${(item.price * Number(guests.value)).toFixed(2)}` : '$0.00';
  document.querySelector('#booking-submit').disabled = !item?.bookable || !remaining;
  document.querySelector('#booking-message').textContent = !state.bookingReady
    ? 'Secure booking will be available when Stripe is configured on the hosted site.'
    : item?.dateValue < new Date().toISOString().slice(0, 10)
      ? 'This class date has passed. Check back for a new class date.'
      : !remaining ? 'This class is sold out.' : '';
}

async function submitClassBooking(event) {
  event.preventDefault();
  const item = state.classes[Number(document.querySelector('#class-select').value)];
  if (!item?.bookable) return;
  const button = document.querySelector('#booking-submit');
  const message = document.querySelector('#booking-message');
  button.disabled = true;
  message.textContent = 'Opening secure payment…';
  try {
    const response = await fetch('/api/class-checkout', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        classId: item.id,
        guests: Number(document.querySelector('#class-guests').value),
        name: document.querySelector('#class-name').value,
        email: document.querySelector('#class-email').value,
        phone: document.querySelector('#class-phone').value,
        dietary: document.querySelector('#class-dietary').value,
      }),
    });
    const result = await response.json();
    if (!response.ok || !result.url) throw new Error(result.error || 'Could not open checkout.');
    location.assign(result.url);
  } catch (error) {
    message.textContent = error.message;
    button.disabled = false;
    if (error.message.includes('spots')) await loadClasses();
  }
}

async function showClassCheckoutResult() {
  const query = new URLSearchParams(location.search);
  const result = query.get('class_checkout');
  if (!result) return;
  go('classes');
  const message = document.querySelector('#booking-message');
  if (result === 'cancelled') message.textContent = 'Payment was cancelled. Your spot has not been booked.';
  else if (result === 'success' && query.get('session_id')) {
    try {
      const response = await fetch(`/api/booking-status?session_id=${encodeURIComponent(query.get('session_id'))}`);
      const booking = await response.json();
      message.textContent = booking.status === 'paid'
        ? 'Payment received. Your class reservation is confirmed!'
        : 'Payment submitted. Your reservation will be confirmed when payment is verified.';
    } catch {
      message.textContent = 'Payment submitted. Please check your payment receipt for confirmation.';
    }
  }
  history.replaceState(null, '', `${location.pathname}#classes`);
}

// Show the selected cooking class with its full description and booking details.
function openClass(index) {
  const item = state.classes[index];
  if (!item) return;
  const detail = document.querySelector('#class-detail');
  detail.dataset.index = index;
  document.querySelector('#class-detail-name').textContent = item.title;
  document.querySelector('#class-detail-description').textContent = item.desc;
  document.querySelector('#class-detail-date').textContent = item.date;
  document.querySelector('#class-detail-time').textContent = item.time;
  document.querySelector('#class-detail-price').textContent = `$${item.price.toFixed(2)}`;
  document.querySelector('#class-detail-spots').textContent = item.spotsRemaining === 0
    ? 'Sold out' : `${item.spotsRemaining} of 8`;
  document.querySelector('#class-detail-book').disabled = !item.bookable;
  const detailImage = document.querySelector('#class-detail-image');
  detailImage.setAttribute('aria-label', item.title);
  detailImage.style.backgroundImage = getComputedStyle(
    document.querySelectorAll('#class-list .class-photo')[index],
  ).backgroundImage;
  findDishImage(item.title).then((image) => {
    if (!detail.hidden && Number(detail.dataset.index) === index) {
      detailImage.style.backgroundImage = `url('${image}')`;
    }
  });
  document.querySelector('#class-list').hidden = true;
  document.querySelector('#classes-heading').hidden = true;
  detail.hidden = false;
  detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
  document.querySelector('#class-detail-back').focus({ preventScroll: true });
}

function closeClass() {
  const detail = document.querySelector('#class-detail');
  const index = Number(detail.dataset.index);
  detail.hidden = true;
  document.querySelector('#class-list').hidden = false;
  document.querySelector('#classes-heading').hidden = false;
  document.querySelector(`[data-class-index="${index}"]`)?.focus({ preventScroll: true });
}

function bookClass() {
  const index = Number(document.querySelector('#class-detail').dataset.index);
  const item = state.classes[index];
  if (!item) return;
  document.querySelector('#class-select').selectedIndex = index;
  updateBookingForm();
  document.querySelector('.booking-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Load the active pickup menu and render its controls and dish cards.
async function loadMenu() {
  const previousItems = cartItems();
  let menu;
  try {
    const response = await fetch('/api/pickup-menu', { cache: 'no-store' });
    if (!response.ok) throw new Error('Pickup server unavailable');
    menu = await response.json();
  } catch {
    menu = null;
  }
  state.pickupMenu = menu;
  if (menu) {
    state.dishes = menu.dishes;
  } else {
    try {
      const response = await fetch('dishes_by_pickup_date.csv');
      if (!response.ok) throw new Error('Could not load the pickup menu');
      const rows = parseMenuCSV(await response.text());
      const date = getLatestDate(rows);
      state.dishes = rows.filter((item) => item.date === date);
    } catch {
      state.dishes = getFallbackDishes();
    }
    state.dishes.forEach((dish) => { dish.id = `${dish.date}|${dish.name}`; });
  }
  setCartItems(previousItems);

  renderMenu();
  updateInventoryUI();
  updateBagCount();
  const date = menu?.date || state.dishes[0]?.date;
  document.querySelector('#cart-pickup-date').textContent = date ? `Pickup on ${new Date(date).toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
  })}` : '';
  const select = document.querySelector('#cart-pickup-time');
  const previousTime = select.value;
  select.replaceChildren(new Option('Choose a pickup time', ''));
  for (const time of menu?.pickupTimes || []) select.add(new Option(time, time));
  select.value = menu?.pickupTimes.includes(previousTime) ? previousTime : '';
  document.querySelector('#cart-pickup-details').hidden = !menu?.orderable;
  document.querySelector('#cart-checkout-availability').textContent = !menu?.checkoutReady
    ? 'Online pickup payment is currently unavailable.'
    : menu.orderable ? '' : 'Pickup orders are closed for this menu.';
}

// Provide a small fallback menu when the menu CSV cannot be loaded.
function getFallbackDishes() {
  return [
    { date: '10/19/2026', name: 'Chicken Caesar Wraps', description: 'Delicious chicken Caesar wraps with homemade croutons', allergens: 'Dairy, Gluten', price: 20, available: 10 },
    { date: '10/19/2026', name: 'Pho Noodle Salad', description: 'Pho noodles mixed with fresh carrots, cucumber, and lemongrass tofu.', allergens: 'Gluten, peanuts', price: 23, available: 10 },
    { date: '10/19/2026', name: 'Harvest Bowl', description: 'Curly kale, sweet potatoes, feta, red onion with a sweet dijon mustard dressing.', allergens: 'Dairy, Gluten', price: 18, available: 10 },
  ];
}

// Render menu cards and attach each dish image.
function renderMenu() {
  const menuList = document.querySelector('#menu-list');
  menuList.innerHTML = state.dishes.map((dish, index) => `
    <article class="menu-item">
      <div class="dish-photo" style="background-image:url('${genericDishImage}')"></div>
      <div class="dish-text">
        <h3>${dish.name}</h3>
        <p>${dish.description}</p>
        <div class="allergens"><strong>Ingredients:</strong> ${dish.allergens || 'Seasonal ingredients'}</div>
      </div>
      <div class="dish-actions">
        <span class="dish-price">$${dish.price.toFixed(2)}</span>
        <button class="button quick-add" type="button" aria-label="Quick add ${dish.name} to bag" data-quick-add="${index}">Quick add</button>
        <div class="stepper">
          <button type="button" aria-label="Decrease ${dish.name}" data-minus="${index}">−</button>
          <span id="qty-${index}">${state.cart[index] || 0}</span>
          <button type="button" aria-label="Increase ${dish.name}" data-plus="${index}">+</button>
        </div>
      </div>
    </article>`).join('');

  state.dishes.forEach((dish, index) => {
    findDishImage(dish.name).then((image) => {
      const photo = document.querySelectorAll('#menu-list .dish-photo')[index];
      if (photo) photo.style.backgroundImage = `url('${image}')`;
    });
  });
}

// Return the remaining inventory for a dish after cart items are reserved.
function inventoryLimit(index) {
  return state.dishes[index]?.available ?? 0;
}

// Change a dish quantity while enforcing its inventory limit.
function changeQty(index, delta) {
  const current = state.cart[index] || 0;
  const limit = inventoryLimit(index);
  const next = Math.max(0, Math.min(limit, current + delta));

  if (delta > 0 && next === current && limit > 0) {
    const message = document.querySelector('#dish-detail-message');
    if (message) message.textContent = `Only ${limit} available.`;
    return false;
  }

  state.cart[index] = next;
  const quantity = document.querySelector(`#qty-${index}`);
  if (quantity) quantity.textContent = next;
  updateBagCount();
  updateInventoryUI();
  updateDishDetailAvailability(index);
  return true;
}

// Render the compact order summary beside the menu.
function renderOrderSummary() {
  const lines = Object.entries(state.cart).filter(([, quantity]) => quantity > 0);
  const total = lines.reduce((sum, [index, quantity]) => sum + state.dishes[index].price * quantity, 0);
  document.querySelector('#order-lines').innerHTML = lines.length
    ? lines.map(([index, quantity]) => `<div class="order-line"><span>${quantity} × ${state.dishes[index].name}</span><span>$${(state.dishes[index].price * quantity).toFixed(2)}</span></div>`).join('')
    : '<p class="muted">No items added yet.</p>';
  document.querySelector('#subtotal').textContent = `$${total.toFixed(2)}`;
  document.querySelector('#checkout-button').disabled = !lines.length;
}

function cartItems() {
  return Object.entries(state.cart).filter(([, quantity]) => quantity > 0)
    .map(([index, quantity]) => ({ id: state.dishes[index].id, quantity }));
}

function setCartItems(items) {
  state.cart = {};
  state.dishes.forEach((dish, index) => {
    const item = items.find(({ id }) => id === dish.id);
    if (item) state.cart[index] = Math.min(dish.available, item.quantity);
  });
}

// Update sold-out labels, quick-add buttons, and the open detail view.
function updateInventoryUI() {
  document.querySelectorAll('#menu-list .menu-item').forEach((card, index) => {
    const dish = state.dishes[index];
    if (!dish) return;
    const remaining = Math.max(0, dish.available - (state.cart[index] || 0));
    const photo = card.querySelector('.dish-photo');
    const content = card.querySelector('.dish-text');
    let note = card.querySelector('.inventory-note');

    if (!note) {
      note = document.createElement('span');
      note.className = 'inventory-note';
      content.append(note);
    }
    const soldOut = remaining <= 0;
    card.classList.toggle('sold-out-card', soldOut);
    note.textContent = soldOut ? 'Sold Out' : `${remaining} available`;
    const quickAdd = card.querySelector('[data-quick-add]');
    if (quickAdd) {
      quickAdd.disabled = soldOut;
      quickAdd.textContent = soldOut ? 'Sold Out' : 'Quick add';
    }
    const badge = photo.querySelector('.sold-out-badge');
    if (soldOut && !badge) {
      const newBadge = document.createElement('span');
      newBadge.className = 'sold-out-badge';
      newBadge.textContent = 'Sold Out';
      photo.append(newBadge);
    } else if (!soldOut && badge) badge.remove();
  });

  const detail = document.querySelector('#dish-detail');
  if (detail && !detail.hidden && detail.dataset.index !== undefined) {
    updateDishDetailAvailability(Number(detail.dataset.index));
  }
  refreshDishBadges();
  renderOrderSummary();
}

// Update the availability message and button for the open dish detail.
function updateDishDetailAvailability(index) {
  const dish = state.dishes[index];
  const status = document.querySelector('#dish-detail-availability');
  const add = document.querySelector('#dish-detail-add');
  const image = document.querySelector('#dish-detail-image');
  if (!dish || !status || !add || !image) return;
  const remaining = Math.max(0, dish.available - (state.cart[index] || 0));
  const soldOut = remaining <= 0;
  status.textContent = soldOut ? 'Sold Out' : `${remaining} available`;
  status.classList.toggle('sold-out', soldOut);
  image.classList.toggle('sold-out', soldOut);
  add.disabled = soldOut;
  add.textContent = soldOut ? 'Sold Out' : 'Add to bag';
}

// Open a dish detail view using the selected menu card.
function openDish(index) {
  const dish = state.dishes[index];
  if (!dish) return;
  const detail = document.querySelector('#dish-detail');
  detail.dataset.index = index;
  document.querySelector('#dish-detail-name').textContent = dish.name;
  document.querySelector('#dish-detail-description').textContent = dish.description;
  document.querySelector('#dish-detail-ingredients').textContent = `Ingredients: ${dish.allergens || 'Seasonal ingredients'}`;
  document.querySelector('#dish-detail-price').textContent = `$${dish.price.toFixed(2)}`;
  const detailImage = document.querySelector('#dish-detail-image');
  detailImage.style.backgroundImage = document.querySelectorAll('#menu-list .dish-photo')[index].style.backgroundImage;
  findDishImage(dish.name).then((image) => {
    if (!detail.hidden && Number(detail.dataset.index) === index) {
      detailImage.style.backgroundImage = `url('${image}')`;
    }
  });
  document.querySelector('#menu-list').hidden = true;
  document.querySelector('.menu-note').hidden = true;
  detail.hidden = false;
  updateDishDetailAvailability(index);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// Close the dish detail view and restore the menu grid.
function closeDish() {
  document.querySelector('#dish-detail').hidden = true;
  document.querySelector('#menu-list').hidden = false;
  document.querySelector('.menu-note').hidden = false;
}

// Add a visible quantity badge to a dish image.
function markDishAdded(index) {
  const photo = document.querySelectorAll('#menu-list .dish-photo')[index];
  if (!photo) return;
  let status = photo.querySelector('.cart-status');
  if (!status) {
    status = document.createElement('span');
    status.className = 'cart-status';
    photo.append(status);
  }
  status.textContent = state.cart[index] || 0;
  status.title = `Items in bag: ${state.cart[index] || 0}`;
}

// Keep dish image badges in sync with the cart.
function refreshDishBadges() {
  document.querySelectorAll('#menu-list .dish-photo').forEach((photo, index) => {
    const quantity = state.cart[index] || 0;
    const status = photo.querySelector('.cart-status');
    if (quantity > 0) markDishAdded(index);
    else if (status) status.remove();
  });
}

// Render the full shopping-bag screen.
function renderCartScreen() {
  const list = document.querySelector('#cart-screen-lines');
  if (!list) return;
  const items = Object.entries(state.cart).filter(([, quantity]) => quantity > 0);
  list.innerHTML = items.length ? '' : '<p class="muted">Your bag is empty.</p>';

  items.forEach(([index, quantity]) => {
    const dish = state.dishes[index];
    const row = document.createElement('div');
    row.className = 'cart-screen-line';
    row.dataset.dishIndex = index;
    const image = document.createElement('div');
    image.className = 'cart-thumb';
    image.style.backgroundImage = document.querySelectorAll('#menu-list .dish-photo')[index]?.style.backgroundImage || '';
    const info = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'cart-screen-item-name';
    name.textContent = dish.name;
    const stepper = document.createElement('div');
    stepper.className = 'cart-stepper';
    stepper.innerHTML = `<button type="button" data-cart-minus="${index}">−</button><span>${quantity}</span><button type="button" data-cart-plus="${index}">+</button>`;
    info.append(name, stepper);
    const price = document.createElement('strong');
    price.className = 'cart-screen-item-price';
    price.textContent = `$${(dish.price * quantity).toFixed(2)}`;
    row.append(image, info, price);
    list.append(row);
  });

  const total = items.reduce((sum, [index, quantity]) => sum + state.dishes[index].price * quantity, 0);
  document.querySelector('#cart-screen-subtotal').textContent = `$${total.toFixed(2)}`;
  document.querySelector('#cart-screen-checkout').disabled = !items.length ||
    !state.pickupMenu?.orderable || state.pickupCheckoutPending;
}

// Update the shopping-bag count and refresh all cart-dependent UI.
function updateBagCount() {
  const count = Object.values(state.cart).reduce((sum, quantity) => sum + quantity, 0);
  const badge = document.querySelector('#bag-count');
  const floatingCart = document.querySelector('#added-cart-float');
  if (badge) badge.textContent = count;
  if (floatingCart) {
    floatingCart.hidden = count === 0;
    document.querySelector('#bag-float-count').textContent = count;
  }
  renderCartScreen();
}

async function submitPickupCheckout(event) {
  event.preventDefault();
  if (state.pickupCheckoutPending || !state.pickupMenu?.orderable) return;
  const order = {
    items: cartItems(),
    pickupDate: state.pickupMenu.date,
    pickupTime: document.querySelector('#cart-pickup-time').value,
    note: document.querySelector('#special-request').value,
  };
  if (!order.items.length) return;
  const message = document.querySelector('#cart-screen-message');
  state.pickupCheckoutPending = true;
  renderCartScreen();
  message.textContent = 'Opening secure payment…';
  try {
    const response = await fetch('/api/pickup-checkout', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(order),
    });
    const result = await response.json();
    if (!response.ok || !result.url) {
      if (response.status === 409) await loadMenu();
      throw new Error(result.error || 'Could not open checkout.');
    }
    try { sessionStorage.setItem('pickup-cart', JSON.stringify(order)); } catch {}
    location.assign(result.url);
  } catch (error) {
    message.textContent = error.message;
    state.pickupCheckoutPending = false;
    renderCartScreen();
  }
}

async function loadPickupCheckout() {
  const query = new URLSearchParams(location.search);
  const action = query.get('pickup_checkout');
  const message = document.querySelector('#cart-screen-message');
  let status;
  if (action === 'cancelled') {
    try {
      const response = await fetch('/api/pickup-checkout/cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: query.get('order_id') }),
      });
      if (response.ok) ({ status } = await response.json());
    } catch {}
    message.textContent = status === 'paid' ? 'Payment received. Your pickup order is confirmed!'
      : status === 'expired' ? 'Checkout cancelled. You can update your bag and try again.'
        : 'Checkout was closed. Items may stay reserved until the session expires.';
  }

  await loadMenu();
  if (!action) return;
  try {
    const saved = JSON.parse(sessionStorage.getItem('pickup-cart'));
    if (action === 'cancelled' && status !== 'paid' && saved && saved.pickupDate === state.pickupMenu?.date) {
      setCartItems(saved.items);
      renderMenu();
      updateInventoryUI();
      updateBagCount();
      const select = document.querySelector('#cart-pickup-time');
      if (state.pickupMenu.pickupTimes.includes(saved.pickupTime)) select.value = saved.pickupTime;
      document.querySelector('#special-request').value = saved.note;
    }
    sessionStorage.removeItem('pickup-cart');
  } catch {}

  if (action === 'success') {
    message.textContent = 'We’re checking your payment.';
    const sessionId = encodeURIComponent(query.get('session_id') || '');
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const response = await fetch(`/api/booking-status?session_id=${sessionId}`, { cache: 'no-store' });
        if (response.ok) ({ status } = await response.json());
      } catch {}
      if (status === 'paid') break;
      if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    message.textContent = status === 'paid' ? 'Payment received. Your pickup order is confirmed!'
      : 'Payment confirmation is pending. Refresh this page to check again.';
    if (status !== 'paid') return;
  }
  history.replaceState(null, '', `${location.pathname}${location.hash}`);
}

// Handle navigation links, menu cards, quantity controls, and cart controls.
function handleDocumentClick(event) {
  const link = event.target.closest('a[href^="#"]');
  const target = link && document.querySelector(link.getAttribute('href'));
  if (link && target) {
    event.preventDefault();
    if (target.classList.contains('page')) go(target.id);
    else target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }

  const plus = event.target.closest('[data-plus]');
  const minus = event.target.closest('[data-minus]');
  const quickAdd = event.target.closest('[data-quick-add]');
  const cartPlus = event.target.closest('[data-cart-plus]');
  const cartMinus = event.target.closest('[data-cart-minus]');
  const card = event.target.closest('#menu-list .menu-item');
  const cartRow = event.target.closest('.cart-screen-line');
  const classCard = event.target.closest('[data-class-index]');

  if (classCard) openClass(Number(classCard.dataset.classIndex));
  else if (plus) changeQty(Number(plus.dataset.plus), 1);
  else if (minus) changeQty(Number(minus.dataset.minus), -1);
  else if (quickAdd) {
    const index = Number(quickAdd.dataset.quickAdd);
    if (!changeQty(index, 1)) return;
    quickAdd.textContent = inventoryLimit(index) <= 0 ? 'Sold Out' : 'Added';
    quickAdd.classList.add('is-adding');
    if (inventoryLimit(index) > 0) setTimeout(() => {
      quickAdd.textContent = 'Quick add';
      quickAdd.classList.remove('is-adding');
    }, 900);
  } else if (cartPlus) changeQty(Number(cartPlus.dataset.cartPlus), 1);
  else if (cartMinus) changeQty(Number(cartMinus.dataset.cartMinus), -1);
  else if (card) openDish([...document.querySelectorAll('#menu-list .menu-item')].indexOf(card));
  else if (cartRow) {
    go('menu');
    setTimeout(() => openDish(Number(cartRow.dataset.dishIndex)), 0);
  }
}

// Show a confirmation message for a submitted form.
function showFormMessage(event, selector, message) {
  event.preventDefault();
  document.querySelector(selector).textContent = message;
}

// Add the selected dish to the bag from its detail view.
function addDishFromDetail() {
  const button = document.querySelector('#dish-detail-add');
  const message = document.querySelector('#dish-detail-message');
  if (button.disabled || button.classList.contains('is-adding')) return;
  const index = Number(document.querySelector('#dish-detail').dataset.index);
  if (!changeQty(index, 1)) return;
  markDishAdded(index);
  button.classList.add('is-adding');
  button.textContent = inventoryLimit(index) <= 0 ? 'Sold Out' : 'Added to the bag';
  button.disabled = inventoryLimit(index) <= 0;
  message.textContent = 'Added to the bag';
  if (inventoryLimit(index) > 0) setTimeout(() => {
    button.classList.remove('is-adding');
    button.disabled = false;
    button.textContent = 'Add to bag';
    message.textContent = '';
  }, 1000);
}

// Register event handlers and start loading the application data.
function initializeApp() {
  document.addEventListener('click', handleDocumentClick);
  window.addEventListener('hashchange', () => go(location.hash.slice(1) || 'home'));
  document.querySelector('#newsletter-form').onsubmit = (event) => showFormMessage(event, '#newsletter-message', 'You’re on the list — thank you!');
  document.querySelector('#booking-form').onsubmit = submitClassBooking;
  document.querySelector('#class-select').onchange = updateBookingForm;
  document.querySelector('#class-guests').onchange = updateBookingForm;
  document.querySelector('#contact-form').onsubmit = (event) => showFormMessage(event, '#contact-message', 'Thanks for reaching out!');
  document.querySelector('#checkout-button').onclick = () => go('cart');
  document.querySelector('#cart-checkout-form').onsubmit = submitPickupCheckout;
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && state.pickupCheckoutPending) {
      state.pickupCheckoutPending = false;
      loadMenu();
      document.querySelector('#cart-screen-message').textContent = 'Any open checkout will hold its items until it expires.';
    }
  });
  document.querySelector('#dish-detail-back').onclick = closeDish;
  document.querySelector('#dish-detail-add').onclick = addDishFromDetail;
  document.querySelector('#class-detail-back').onclick = closeClass;
  document.querySelector('#class-detail-book').onclick = bookClass;
  loadClasses().then(showClassCheckoutResult);
  loadPickupCheckout();
  go(state.route);
}

initializeApp();
