const sessionKey = 'deshmanSession';
const catalogStore = 'catalog';
const demoIds = new Set(['demo-1', 'demo-2', 'demo-3', 'demo-4']);
const currentYear = new Date().getFullYear();
const defaultColors = [
  'Бежевый', 'Белый', 'Бордовый', 'Голубой', 'Жёлтый', 'Зелёный', 'Золотистый',
  'Коричневый', 'Красный', 'Оранжевый', 'Серебристый', 'Серый', 'Синий', 'Фиолетовый', 'Чёрный'
];
const specChoices = {
  fuel: ['Бензин', 'Дизель', 'Гибрид'],
  body: ['Седан', 'Хэтчбек', 'Универсал', 'Лифтбек', 'Кроссовер', 'Внедорожник', 'Минивэн', 'Купе', 'Пикап', 'Фургон'],
  drive: ['Передний привод', 'Задний привод', 'Полный привод'],
  trans: ['Автомат', 'Механика', 'Робот', 'Вариатор']
};
const phoneFormatError = 'Неверный формат номера. Введите цифры. Знак + можно поставить только в начале.';
const storageMode = document.body.dataset.storage;
const sharedMode = storageMode === 'server' || storageMode === 'local-server';
const viewTitles = { catalog: 'Автомобили', favorites: 'Избранное', cart: 'Корзина' };
const carWords = { one: 'автомобиль', few: 'автомобиля', many: 'автомобилей' };
const pluralRules = new Intl.PluralRules('ru-RU');
const numberFormat = new Intl.NumberFormat('ru-RU');
const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'long', timeZone: 'UTC' });

const byId = id => document.getElementById(id);
const grid = byId('carGrid');
const dialog = byId('modalDialog');
const content = byId('modalContent');
const feedback = byId('modalFeedback');
const search = byId('search');
const priceFrom = byId('priceFrom');
const priceTo = byId('priceTo');
const powerFrom = byId('powerFrom');
const yearFrom = byId('yearFrom');
const yearTo = byId('yearTo');
const colorFilter = byId('colorFilter');
const statusFilter = byId('statusFilter');
const specFilters = {
  fuel: byId('fuelFilter'),
  body: byId('bodyFilter'),
  drive: byId('driveFilter'),
  trans: byId('transFilter')
};
const selects = [yearFrom, yearTo, colorFilter, statusFilter, ...Object.values(specFilters)];
const numericFilters = [priceFrom, priceTo, powerFrom];

const database = openDatabase();
const catalogChanges = typeof BroadcastChannel === 'function' ? new BroadcastChannel('deshmanCatalog') : null;
let catalog = { cars: [], favorites: [], reservations: [] };
let browserCars = [];
let session = sharedMode ? { role: 'guest' } : readSession();
let view = 'catalog';
let detailId = null;
let releasePreviews = null;
let toastTimer;
let serverWrites = Promise.resolve();
let serverReads = 0;

function readStorage(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function readLegacyCatalog() {
  const saved = readStorage('deshmanCars', []);
  const cars = saved.filter(car => !demoIds.has(car.id));
  const ids = new Set(cars.map(car => car.id));
  const favorites = readStorage('deshmanFavs', []).filter(id => ids.has(id));
  return { cars, favorites, reservations: [] };
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('deshmanAuto', 1);
    let migrated = false;
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(catalogStore);
      store.put(readLegacyCatalog(), 'state');
      migrated = true;
    };
    request.onsuccess = () => {
      if (migrated) {
        try {
          localStorage.removeItem('deshmanCars');
          localStorage.removeItem('deshmanFavs');
        } catch {
          // The catalog has already been committed in IndexedDB.
        }
      }
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
}

function readSession() {
  const previousRole = readStorage('deshmanRole', 'guest');
  const stored = readStorage(sessionKey, { role: previousRole === 'admin' ? 'admin' : 'guest' });
  if (stored.role === 'admin') return stored;
  const buyer = stored.role === 'client' ? storedPhone(stored.buyer) : null;
  return buyer ? { role: 'client', buyer } : { role: 'guest' };
}

function storedPhone(value) {
  return typeof value === 'string' && value && !/\D/.test(value) ? value : null;
}

function phoneNumber(value) {
  if (typeof value !== 'string') return null;
  if (value.startsWith('+')) return storedPhone(value.slice(1));
  const digits = storedPhone(value);
  if (!digits) return null;
  if (digits.length === 10) return `7${digits}`;
  if (digits.length === 11 && digits.startsWith('8')) return `7${digits.slice(1)}`;
  return digits;
}

async function transactCatalog(change) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(catalogStore, change ? 'readwrite' : 'readonly');
    const store = transaction.objectStore(catalogStore);
    const request = store.get('state');
    let draft;
    let error;

    request.onsuccess = () => {
      draft = request.result;
      if (!change) return;
      try {
        error = change(draft, readSession());
        if (!error) store.put(draft, 'state');
      } catch (exception) {
        transaction.abort();
        reject(exception);
      }
    };
    transaction.oncomplete = () => resolve({ draft, error });
    transaction.onabort = () => reject(transaction.error);
  });
}

async function serverRequest(command) {
  let response;
  let body;
  try {
    response = await fetch(command ? './api/action' : './api/state', command ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command)
    } : { cache: 'no-store' });
    body = await response.json();
  } catch {
    throw new Error('Сервер недоступен. Попробуйте ещё раз.');
  }
  if (!response.ok) throw new Error(body.error || 'Сервер не смог выполнить действие.');
  return body;
}

function applyServerState(state) {
  const changed = session.role !== state.session.role || session.buyer !== state.session.buyer;
  if (changed && detailId) closeModal();
  session = state.session;
  catalog = { ...catalog, cars: state.cars, reservations: state.reservations };
  if (view === 'cart' && session.role !== 'client') view = 'catalog';
}

async function syncServer(command) {
  if (command) {
    const write = serverWrites.then(() => serverRequest(command)).then(applyServerState);
    serverWrites = write.catch(() => {});
    return write;
  }

  const writes = serverWrites;
  const read = ++serverReads;
  await writes;
  const state = await serverRequest();
  if (writes === serverWrites && read === serverReads) applyServerState(state);
}

async function updateCatalog(change, command) {
  const sendToServer = sharedMode && command;
  try {
    if (sendToServer) {
      await syncServer(command);
    } else {
      const { draft, error } = await transactCatalog(change);
      if (error) {
        toast(error);
        return false;
      }
      catalog = sharedMode ? { ...catalog, favorites: draft.favorites } : draft;
    }
  } catch (error) {
    toast(sendToServer ? error.message : 'В браузере не удалось сохранить изменения. Проверьте доступное место.');
    return false;
  }

  updateColorFilter();
  render();
  if (!sendToServer) catalogChanges?.postMessage(null);
  return true;
}

async function refreshCatalog(showError = true) {
  const local = await transactCatalog().then(result => result.draft, readLegacyCatalog);
  if (sharedMode) {
    browserCars = local.cars;
    catalog.favorites = local.favorites;
    try {
      await syncServer();
    } catch (error) {
      if (showError) toast(error.message);
    }
  } else {
    catalog = local;
  }
  updateColorFilter();
  render();
  if (detailId) {
    if (findCar(detailId)) openDetails(detailId);
    else closeModal();
  }
}

function saveSession(next) {
  try {
    localStorage.setItem(sessionKey, JSON.stringify(next));
  } catch {
    toast('В браузере не удалось сохранить вход.');
    return false;
  }

  session = next;
  if (view === 'cart' && session.role !== 'client') view = 'catalog';
  render();
  return true;
}

function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, symbol => entities[symbol]);
}

const priceText = value => `${numberFormat.format(value)} ₽`;
const carName = car => `${car.make} ${car.model}`;
const colorKey = value => (value || '').trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/g, ' ');
const newId = () => crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-');
const findCar = id => catalog.cars.find(car => car.id === id);
const findReservation = id => catalog.reservations.find(reservation => reservation.carId === id);
const bookingPhone = reservation => phoneNumber(String(reservation?.phone ?? '').replace(/[\s()-]/g, ''))
  || storedPhone(reservation?.buyer);
const ownsReservation = reservation => session.role === 'client' && bookingPhone(reservation) === session.buyer;

function carsAvailableForImport() {
  const sharedIds = new Set(catalog.cars.map(car => car.id));
  return browserCars.filter(car => !sharedIds.has(car.id));
}

function updateColorFilter() {
  const selected = colorFilter.value;
  const colors = new Map(defaultColors.map(color => [colorKey(color), color]));
  for (const car of catalog.cars) {
    const key = colorKey(car.color);
    if (key && !colors.has(key)) colors.set(key, car.color.trim());
  }

  const options = [...colors.entries()]
    .sort(([, first], [, second]) => first.localeCompare(second, 'ru'))
    .map(([key, label]) => new Option(label, key));
  colorFilter.replaceChildren(new Option('Любой цвет', ''), ...options);
  if (colors.has(selected)) colorFilter.value = selected;
}

function carPhotos(car) {
  return [car.image, ...(car.images || [])].filter(Boolean);
}

function carButton(action, id, label, style = 'light') {
  return `<button type="button" class="btn ${style}" data-action="${action}" data-id="${escapeHtml(id)}">${label}</button>`;
}

function carActions(id, reservation) {
  if (session.role === 'admin') {
    return reservation ? carButton('cancel', id, 'Отменить бронь', 'danger')
      : carButton('confirm', id, 'Подтвердить бронь', 'orange');
  }
  if (!reservation) return carButton('book', id, 'Забронировать', 'orange');
  if (!ownsReservation(reservation)) return '<button type="button" class="btn light" disabled>Забронирован</button>';
  if (view === 'cart') return carButton('cancel', id, 'Отменить бронь', 'danger');
  return carButton('cart', id, 'В корзине', 'orange');
}

function adminActions(id) {
  if (session.role !== 'admin') return '';
  return `<div class="admin-actions">
    ${carButton('edit', id, 'Редактировать')}${carButton('delete', id, 'Удалить', 'danger')}
  </div>`;
}

function reservationInfo(reservation) {
  if (!reservation) return '';
  const phone = bookingPhone(reservation);
  if (session.role === 'admin' && phone) {
    const formatted = phone.length === 11 && phone.startsWith('7')
      ? `+7 (${phone.slice(1, 4)}) ${phone.slice(4, 7)}-${phone.slice(7, 9)}-${phone.slice(9)}`
      : `+${phone}`;
    return `<dl class="reservation-info"><div><dt>Телефон покупателя</dt><dd><a href="tel:+${phone}">${formatted}</a></dd></div></dl>`;
  }

  const date = new Date(reservation.date);
  if (view !== 'cart' || !ownsReservation(reservation) || isNaN(date.getTime())) return '';
  return `<dl class="reservation-info">
    <div><dt>Дата просмотра</dt><dd>${dateFormat.format(date)}</dd></div>
    <div><dt>Планируемый задаток</dt><dd>${priceText(reservation.deposit)}</dd></div>
  </dl>`;
}

function renderCard(car, reservation) {
  const id = escapeHtml(car.id);
  const name = escapeHtml(carName(car));
  const photo = car.image || car.images?.find(Boolean);
  const isFavorite = catalog.favorites.includes(car.id);
  const status = reservation ? 'Забронирован' : (car.tag || 'В наличии');

  return `<article class="car-card">
    <div class="car-image">
      <button type="button" class="car-photo-button" data-action="details" data-id="${id}" aria-label="Открыть карточку ${name}">
        ${photo ? `<img loading="lazy" src="${escapeHtml(photo)}" alt="">` : '<span class="photo-placeholder">Нет фото</span>'}
        <span class="photo-open">Подробнее ↗</span>
      </button>
      <span class="tag${reservation ? ' reserved' : ''}">${escapeHtml(status)}</span>
      <button type="button" class="fav${isFavorite ? ' active' : ''}" data-action="favorite" data-id="${id}"
        aria-label="Избранное — ${name}" aria-pressed="${isFavorite}">${isFavorite ? '♥' : '♡'}</button>
    </div>
    <div class="car-body">
      <div class="car-title-line">
        <button type="button" class="car-title" data-action="details" data-id="${id}">${name}</button>
        <span class="year">${escapeHtml(car.year)} год</span>
      </div>
      <div class="car-price">${priceText(car.price)}</div>
      <div class="specs">
        ${[car.fuel, car.engine, car.power && `${car.power} л. с.`, car.trans, car.drive, car.body]
          .filter(Boolean).map(spec => `<span class="spec">${escapeHtml(spec)}</span>`).join('')}
      </div>
      ${reservationInfo(reservation)}
      <div class="card-bottom">
        ${carButton('details', car.id, 'Подробнее')}${carActions(car.id, reservation)}
      </div>
      ${adminActions(car.id)}
    </div>
  </article>`;
}

function wholeAmount(input) {
  const value = input.value.replace(/\s/g, '');
  if (!value) return null;
  const amount = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(amount) ? amount : NaN;
}

function readFilters() {
  const amounts = numericFilters.map(wholeAmount);
  const [priceMin, priceMax, powerMin] = amounts;
  const wrongPriceOrder = priceMin !== null && priceMax !== null && priceMin > priceMax;
  numericFilters.forEach((input, index) =>
    input.setAttribute('aria-invalid', Number.isNaN(amounts[index]) || (index < 2 && wrongPriceOrder)));

  let error = '';
  if (Number.isNaN(priceMin) || Number.isNaN(priceMax)) error = 'Введите цену в рублях целым числом.';
  else if (wrongPriceOrder) error = 'Цена «от» должна быть не выше цены «до».';
  else if (Number.isNaN(powerMin)) error = 'Введите мощность целым числом.';
  else if (yearFrom.value !== 'all' && yearTo.value !== 'all' && Number(yearFrom.value) > Number(yearTo.value)) {
    error = 'Год «от» должен быть не позже года «до».';
  }

  return {
    priceMin, priceMax, powerMin, error,
    query: search.value.trim().toLowerCase(),
    from: yearFrom.value, to: yearTo.value,
    color: colorFilter.value, status: statusFilter.value,
    specs: Object.entries(specFilters).map(([field, select]) => [field, select.value])
  };
}

function matchesFilters(car, reservation, filters) {
  return carName(car).toLowerCase().includes(filters.query)
    && (filters.priceMin === null || car.price >= filters.priceMin)
    && (filters.priceMax === null || car.price <= filters.priceMax)
    && (filters.from === 'all' || car.year >= Number(filters.from))
    && (filters.to === 'all' || car.year <= Number(filters.to))
    && (!filters.color || colorKey(car.color) === filters.color)
    && (filters.powerMin === null || (car.power && car.power >= filters.powerMin))
    && filters.specs.every(([field, value]) => value === 'all' || car[field] === value)
    && (filters.status === 'all' || filters.status === (reservation ? 'reserved' : 'available'));
}

function render() {
  const inCatalog = view === 'catalog';
  const carIds = new Set(catalog.cars.map(car => car.id));
  const favorites = new Set(catalog.favorites.filter(id => carIds.has(id)));
  const reservations = new Map(catalog.reservations.map(reservation => [reservation.carId, reservation]));
  const ownReservations = catalog.reservations.filter(ownsReservation);
  const filters = readFilters();

  let cars;
  let emptyMessage;
  if (view === 'favorites') {
    cars = catalog.cars.filter(car => favorites.has(car.id));
    emptyMessage = 'Пока нет избранных автомобилей.';
  } else if (view === 'cart') {
    cars = catalog.cars.filter(car => ownsReservation(reservations.get(car.id)));
    emptyMessage = 'В корзине пока нет забронированных автомобилей.';
  } else if (filters.error) {
    cars = [];
    emptyMessage = filters.error;
  } else {
    cars = catalog.cars.filter(car => matchesFilters(car, reservations.get(car.id), filters));
    emptyMessage = catalog.cars.length
      ? 'По этим параметрам ничего не найдено. Попробуйте изменить фильтры.'
      : 'В каталоге пока нет объявлений.';
  }

  byId('catalogTitle').textContent = viewTitles[view];
  byId('catalogFilters').hidden = !inCatalog;
  byId('catalogNote').hidden = !inCatalog;
  byId('backToCatalog').hidden = inCatalog;
  byId('adminBanner').classList.toggle('show', inCatalog && session.role === 'admin');
  byId('importCars').hidden = !sharedMode || session.role !== 'admin' || carsAvailableForImport().length === 0;
  byId('loginOpen').textContent = { admin: 'Админ · выйти', client: 'Клиент · выйти', guest: 'Войти ↗' }[session.role];

  byId('favoriteTop').setAttribute('aria-pressed', view === 'favorites');
  byId('favoriteBottom').setAttribute('aria-pressed', view === 'favorites');
  byId('favCount').textContent = favorites.size;
  byId('cartOpen').hidden = session.role !== 'client';
  byId('cartOpen').setAttribute('aria-pressed', view === 'cart');
  byId('cartCount').textContent = ownReservations.length;

  byId('resultCount').textContent = `${cars.length} ${carWords[pluralRules.select(cars.length)]}`;
  byId('emptyState').hidden = cars.length > 0;
  byId('emptyState').textContent = emptyMessage;
  grid.innerHTML = cars.map(car => renderCard(car, reservations.get(car.id))).join('');
}

function showView(next, scroll = true) {
  if (next === 'cart' && session.role !== 'client') return;
  closeModal();
  view = next;
  render();
  if (sharedMode && next === 'cart') refreshCatalog();
  if (scroll) {
    byId('catalog').scrollIntoView();
    byId('catalogTitle').focus({ preventScroll: true });
  }
}

function clearModalFeedback() {
  feedback.hidden = true;
  feedback.textContent = '';
}

function showModal(title, description, html) {
  releasePreviews?.();
  releasePreviews = null;
  detailId = null;
  clearModalFeedback();
  byId('modalTitle').textContent = title;
  byId('modalDesc').textContent = description;
  byId('modalDesc').hidden = !description;
  content.innerHTML = html;
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  (content.querySelector('form input') || byId('modalClose')).focus({ preventScroll: true });
  return content.firstElementChild;
}

function closeModal() {
  if (!dialog.open) return;
  dialog.close();
  releasePreviews?.();
  releasePreviews = null;
  detailId = null;
  content.replaceChildren();
}

function toast(message) {
  if (dialog.open) {
    feedback.textContent = message;
    feedback.hidden = false;
    feedback.scrollIntoView({ block: 'nearest' });
    return;
  }

  const element = byId('toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove('show'), 2600);
}

function openDetails(id) {
  const car = findCar(id);
  if (!car) return;
  const reservation = findReservation(id);
  const photos = carPhotos(car);
  const specs = [
    ['Год выпуска', car.year],
    ['Пробег', car.mileage],
    ['Тип двигателя', car.fuel],
    ['Объём двигателя', car.engine],
    ['Мощность', car.power && `${car.power} л. с.`],
    ['Коробка передач', car.trans],
    ['Привод', car.drive],
    ['Кузов', car.body],
    ['Цвет', car.color]
  ];

  showModal(carName(car), `${car.year} год · ${car.color || 'цвет уточняйте'}`, `
    <div class="detail-layout">
      <div>
        <div class="detail-main">
          ${photos.length
            ? `<img id="detailPhoto" src="${escapeHtml(photos[0])}" alt="${escapeHtml(carName(car))}">`
            : '<span class="photo-placeholder">Нет фото</span>'}
          ${photos.length > 1 ? `
            <button type="button" class="gallery-arrow prev" aria-label="Предыдущее фото" data-photo="-1">‹</button>
            <button type="button" class="gallery-arrow next" aria-label="Следующее фото" data-photo="1">›</button>
            <span class="gallery-count" id="galleryCount" aria-live="polite">1 / ${photos.length}</span>
          ` : ''}
        </div>
        ${photos.length > 1 ? `<div class="thumbs">${photos.map((src, index) => `
          <button type="button" class="thumb${index === 0 ? ' selected' : ''}" data-photo-index="${index}" aria-label="Фото ${index + 1}">
            <img src="${escapeHtml(src)}" alt="" loading="lazy" decoding="async">
          </button>
        `).join('')}</div>` : ''}
      </div>
      <div class="detail-copy">
        ${reservation ? '<span class="tag reserved detail-tag">Забронирован</span>' : ''}
        <div class="detail-price">${priceText(car.price)}</div>
        <p class="detail-description">${escapeHtml(car.description || 'Подробные характеристики автомобиля уточняйте у менеджера.')}</p>
        <div class="detail-specs">
          ${specs.map(([label, value]) => `<div><span>${label}</span><b>${escapeHtml(value || 'Уточняйте')}</b></div>`).join('')}
        </div>
        <div class="detail-actions">${carActions(id, reservation)}</div>
        ${reservationInfo(reservation)}
        ${adminActions(id)}
      </div>
    </div>
  `);
  detailId = id;

  let photoIndex = 0;
  const thumbs = content.querySelectorAll('[data-photo-index]');
  function selectPhoto(index) {
    photoIndex = (index + photos.length) % photos.length;
    byId('detailPhoto').src = photos[photoIndex];
    byId('galleryCount').textContent = `${photoIndex + 1} / ${photos.length}`;
    thumbs.forEach((thumb, position) => thumb.classList.toggle('selected', position === photoIndex));
  }
  thumbs.forEach(thumb => thumb.onclick = () => selectPhoto(Number(thumb.dataset.photoIndex)));
  content.querySelectorAll('[data-photo]').forEach(button => {
    button.onclick = () => selectPhoto(photoIndex + Number(button.dataset.photo));
  });
}

async function passwordDigest(password, salt) {
  if (!crypto.subtle) throw new Error('Запустите сайт через локальный сервер или HTTPS для входа покупателя.');
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const digest = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: encoder.encode(salt), iterations: 150000, hash: 'SHA-256' }, key, 256);
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

async function signIn(mode, login, password) {
  if (sharedMode) {
    await syncServer({ action: 'login', mode, login, password });
    updateColorFilter();
    render();
    return true;
  }
  if (mode === 'admin') {
    if (password) throw new Error('Для локального демо-входа с этим логином оставьте пароль пустым.');
    return saveSession({ role: 'admin' });
  }

  const buyer = phoneNumber(login);
  const { draft } = await transactCatalog();
  const account = draft.accounts?.[buyer];
  if (mode === 'register') {
    if (account) throw new Error('Этот номер уже зарегистрирован. Войдите с вашим паролем.');
    const salt = newId();
    const digest = await passwordDigest(password, salt);
    const { error } = await transactCatalog(state => {
      state.accounts ||= {};
      if (state.accounts[buyer]) return 'Этот номер уже зарегистрирован. Войдите с вашим паролем.';
      state.accounts[buyer] = { salt, digest };
    });
    if (error) throw new Error(error);
  } else if (!account || await passwordDigest(password, account.salt) !== account.digest) {
    throw new Error('Номер или пароль не совпадают. Для первого входа выберите «Регистрация».');
  }
  return saveSession({ role: 'client', buyer });
}

function restrictLoginInput(input, allowAdmin = false) {
  const acceptable = value => value === '' || value === '+' || phoneNumber(value) !== null
    || (allowAdmin && 'admin'.startsWith(value));
  const error = byId(input.getAttribute('aria-describedby'));
  let lastValue = input.value;

  function setError(message = '') {
    error.textContent = message;
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  input.addEventListener('beforeinput', event => {
    if (!event.cancelable || !event.inputType?.startsWith('insert') || typeof event.data !== 'string') return;
    const nextValue = input.value.slice(0, input.selectionStart) + event.data + input.value.slice(input.selectionEnd);
    if (acceptable(nextValue)) return;
    event.preventDefault();
    setError(phoneFormatError);
  });

  input.addEventListener('input', () => {
    if (!acceptable(input.value)) {
      input.value = lastValue;
      setError(phoneFormatError);
      return;
    }
    lastValue = input.value;
    setError();
    clearModalFeedback();
  });

  input.addEventListener('blur', () => {
    if (input.value && !phoneNumber(input.value) && !(allowAdmin && input.value === 'admin')) {
      setError(phoneFormatError);
    }
  });
  return setError;
}

function openLogin(register = false, previousPhone = '') {
  const title = register ? 'Регистрация покупателя' : 'Вход в DESHMAN AUTO';
  const form = showModal(title, '', `
    <form class="form" id="loginForm" novalidate>
      <div class="login-choices" aria-label="Режим входа">
        <button type="button" class="btn light" data-login-mode="login" aria-pressed="${!register}">Вход</button>
        <button type="button" class="btn light" data-login-mode="register" aria-pressed="${register}">Регистрация</button>
      </div>
      <div>
        <label>Номер телефона
          <input name="login" type="text" inputmode="${register ? 'tel' : 'text'}" autocomplete="username"
            autocapitalize="none" spellcheck="false" value="${escapeHtml(previousPhone)}" placeholder="+79991234567"
            aria-describedby="loginFormatError" required>
        </label>
        <small id="loginFormatError" class="field-error" aria-live="polite"></small>
      </div>
      <label>Пароль<input name="password" type="password" autocomplete="${register ? 'new-password' : 'current-password'}"></label>
      <button class="btn" type="submit">${register ? 'Зарегистрироваться' : 'Войти'}</button>
    </form>
  `);

  const loginInput = form.elements.login;
  form.querySelectorAll('[data-login-mode]').forEach(button => {
    button.onclick = () => openLogin(button.dataset.loginMode === 'register',
      phoneNumber(loginInput.value) !== null ? loginInput.value : '');
  });
  const setLoginError = restrictLoginInput(loginInput, !register);
  form.onsubmit = async event => {
    event.preventDefault();
    const login = loginInput.value;
    const admin = !register && login === 'admin';
    const password = form.elements.password.value;
    if (!admin && !phoneNumber(login)) {
      setLoginError(login ? phoneFormatError : 'Введите номер телефона.');
      loginInput.focus();
      return;
    }
    setLoginError();
    if ((!admin || storageMode === 'server') && !password) return toast('Введите пароль.');

    const mode = register ? 'register' : admin ? 'admin' : 'client';
    clearModalFeedback();
    const controls = form.querySelectorAll('button');
    controls.forEach(button => button.disabled = true);
    try {
      if (!await signIn(mode, login, password)) return;
      if (form.isConnected) closeModal();
      toast(register ? 'Аккаунт создан' : 'Вход выполнен');
    } catch (error) {
      if (form.isConnected) toast(error.message);
    } finally {
      controls.forEach(button => button.disabled = false);
    }
  };
}

function openBooking(id) {
  const car = findCar(id);
  if (!car || session.role === 'admin') return;
  if (findReservation(id)) return toast('Автомобиль уже забронирован.');
  const tel = byId('salonCall').getAttribute('href');
  const number = byId('salonPhone').textContent.trim();
  showModal('Бронирование по телефону', carName(car), `
    <div class="call-booking">
      <p>Назовите автомобиль и свой номер телефона. После подтверждения войдите с этим номером и откройте корзину.</p>
      <a class="btn orange" href="${escapeHtml(tel)}">Позвонить ${escapeHtml(number)}</a>
    </div>
  `);
}

function openReservationConfirmation(id) {
  const car = findCar(id);
  if (!car || session.role !== 'admin') return;
  if (findReservation(id)) return toast('Автомобиль уже забронирован.');
  const form = showModal('Подтвердить бронь', carName(car), `
    <form class="form" id="confirmBookingForm" novalidate>
      <div>
        <label>Номер телефона покупателя
          <input name="phone" type="tel" inputmode="tel" placeholder="+79991234567"
            aria-describedby="bookingPhoneError" required>
        </label>
        <small id="bookingPhoneError" class="field-error" aria-live="polite"></small>
      </div>
      <button class="btn orange" type="submit">Подтвердить бронь</button>
    </form>
  `);
  const phoneInput = form.elements.phone;
  const setBookingError = restrictLoginInput(phoneInput);
  form.onsubmit = async event => {
    event.preventDefault();
    const phone = phoneInput.value;
    const number = phoneNumber(phone);
    if (!number) {
      setBookingError(phone ? phoneFormatError : 'Введите номер телефона.');
      phoneInput.focus();
      return;
    }
    setBookingError();

    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    const saved = await updateCatalog((draft, actor) => {
      if (actor.role !== 'admin') return 'Войдите как администратор.';
      if (!draft.cars.some(item => item.id === id)) return 'Объявление больше недоступно.';
      if (draft.reservations.some(item => item.carId === id)) return 'Автомобиль уже забронирован.';
      draft.reservations.push({ id: newId(), carId: id, buyer: number });
    }, { action: 'confirm-reservation', id, phone });

    if (saved) {
      if (form.isConnected) closeModal();
      toast('Бронь подтверждена');
    } else {
      submit.disabled = false;
    }
  };
}

async function cancelBooking(id) {
  const car = findCar(id);
  const reservation = findReservation(id);
  if (!car || !reservation || (session.role !== 'admin' && !ownsReservation(reservation))) return;
  if (!window.confirm(`Отменить бронь на «${carName(car)}»?`)) return;

  const saved = await updateCatalog((draft, actor) => {
    const index = draft.reservations.findIndex(item => item.carId === id && item.id === reservation.id);
    if (index < 0) return 'Бронирование больше недоступно.';
    const owned = actor.role === 'client' && actor.buyer === bookingPhone(draft.reservations[index]);
    if (actor.role !== 'admin' && !owned) return 'Отменить бронь может администратор или её покупатель.';
    draft.reservations.splice(index, 1);
  }, { action: 'cancel-reservation', id, reservationId: reservation.id });

  if (saved) {
    if (detailId === id) closeModal();
    toast('Бронирование отменено');
  }
}

async function compressPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();

    const scale = Math.min(1, 1440 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.74);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function specSelect(field, label, value) {
  const options = specChoices[field];
  const available = value && !options.includes(value) ? [...options, value] : options;
  return `<label>${label}<select name="${field}">
    <option value="">Уточняется</option>
    ${available.map(choice => `<option${choice === value ? ' selected' : ''}>${escapeHtml(choice)}</option>`).join('')}
  </select></label>`;
}

function openCarForm(id) {
  if (session.role !== 'admin') return;
  const car = id ? findCar(id) : null;
  if (id && !car) return;

  const value = key => escapeHtml(car?.[key]);
  const carId = car?.id || `added-${newId()}`;
  const existingPhotos = car ? carPhotos(car) : [];
  const submitLabel = car ? 'Сохранить изменения' : 'Добавить объявление';

  const form = showModal(car ? 'Редактирование объявления' : 'Новое объявление',
    car ? carName(car) : 'Заполните основные характеристики автомобиля', `
    <form class="form" id="carForm">
      <label>Марка<input name="make" value="${value('make')}" required placeholder="Например, Toyota"></label>
      <label>Модель<input name="model" value="${value('model')}" required placeholder="Например, Camry"></label>
      <div class="role-switch">
        <label>Год<input name="year" type="number" min="1980" max="${Math.max(2035, currentYear)}" value="${value('year')}" required></label>
        <label>Цена, ₽<input name="price" type="number" min="1" value="${value('price')}" required></label>
      </div>
      <div class="role-switch">
        ${specSelect('fuel', 'Тип двигателя', car?.fuel)}
        <label>Объём двигателя<input name="engine" value="${value('engine')}" required placeholder="2.0 л"></label>
      </div>
      <div class="role-switch">
        <label>Мощность, л. с.<input name="power" type="number" min="1" value="${value('power')}" placeholder="150"></label>
        ${specSelect('trans', 'Коробка', car ? car.trans : 'Автомат')}
      </div>
      <div class="role-switch">
        ${specSelect('body', 'Тип кузова', car?.body)}
        ${specSelect('drive', 'Привод', car?.drive)}
      </div>
      <div class="role-switch">
        <label>Цвет<input name="color" list="carColors" value="${value('color')}" placeholder="Например, белый"></label>
        <label>Пробег<input name="mileage" value="${value('mileage')}" placeholder="Например, 85 000 км"></label>
      </div>
      <datalist id="carColors">${Array.from(colorFilter.options).slice(1)
        .map(option => `<option value="${escapeHtml(option.label)}"></option>`).join('')}</datalist>
      <label>Описание<textarea name="description" rows="3" placeholder="Кратко опишите автомобиль">${value('description')}</textarea></label>
      <label>Фотографии автомобиля<input id="carPhotoFiles" name="photos" type="file" accept="image/*" multiple${car ? '' : ' required'}></label>
      <small class="upload-note">${car
        ? 'Выберите новые фото, чтобы заменить набор, или уберите фото крестиком. Изменения применятся при сохранении карточки.'
        : 'Фотографии сохранятся в этом браузере.'}</small>
      <div class="photo-preview" id="photoPreview"></div>
      <button class="btn" type="submit">${submitLabel}</button>
    </form>
  `);

  const picker = byId('carPhotoFiles');
  const preview = byId('photoPreview');
  const submit = form.querySelector('[type=submit]');
  const savedPhotos = existingPhotos.map((src, position) => ({ src, position }));
  let pendingPhotos = [];
  const displayedPhotos = () => pendingPhotos.length ? pendingPhotos : savedPhotos;

  releasePreviews = () => {
    pendingPhotos.forEach(({ src }) => URL.revokeObjectURL(src));
    pendingPhotos = [];
  };
  function showPreviews() {
    preview.innerHTML = displayedPhotos().map(({ src }, index) => `<div class="preview-item">
      <img src="${escapeHtml(src)}" alt="Фото ${index + 1}" loading="lazy" decoding="async"><span>${index + 1}</span>
      ${car ? `<button type="button" class="photo-remove" data-remove-photo="${index}"
        aria-label="Удалить фото ${index + 1}">×</button>` : ''}
    </div>`).join('');
  }
  showPreviews();

  preview.onclick = event => {
    const button = event.target.closest('button[data-remove-photo]');
    if (!button || button.disabled) return;
    const photos = displayedPhotos();
    const index = Number(button.dataset.removePhoto);
    if (!window.confirm(`Удалить фото ${index + 1}?`)) return;

    const [removed] = photos.splice(index, 1);
    if (removed.file) {
      URL.revokeObjectURL(removed.src);
      if (!pendingPhotos.length) picker.value = '';
    }
    showPreviews();
    const next = Math.min(index, displayedPhotos().length - 1);
    (preview.querySelector(`[data-remove-photo="${next}"]`) || picker).focus();
  };

  picker.onchange = () => {
    releasePreviews();
    clearModalFeedback();
    pendingPhotos = Array.from(picker.files, file => ({ file, src: URL.createObjectURL(file) }));
    showPreviews();
  };

  function setSaving(message = '') {
    const saving = !!message;
    picker.disabled = submit.disabled = saving;
    preview.querySelectorAll('button[data-remove-photo]').forEach(button => button.disabled = saving);
    submit.textContent = message || submitLabel;
  }

  form.onsubmit = async event => {
    event.preventDefault();
    clearModalFeedback();
    const values = new FormData(form);
    const fields = {
      make: values.get('make').trim(),
      model: values.get('model').trim(),
      year: Number(values.get('year')),
      price: Number(values.get('price')),
      engine: values.get('engine').trim(),
      fuel: values.get('fuel'),
      body: values.get('body'),
      power: values.get('power') ? Number(values.get('power')) : null,
      trans: values.get('trans'),
      color: values.get('color').trim(),
      mileage: values.get('mileage').trim(),
      drive: values.get('drive').trim(),
      description: values.get('description').trim()
    };
    const files = pendingPhotos.map(({ file }) => file);
    const photoPositions = car && !files.length && savedPhotos.length !== existingPhotos.length
      ? savedPhotos.map(({ position }) => position)
      : undefined;
    if (!fields.make || !fields.model || !fields.engine) return toast('Заполните марку, модель и двигатель.');
    if (!car && !files.length) return toast('Добавьте фотографии автомобиля.');

    setSaving(files.length ? 'Подготавливаю фото…' : 'Сохраняю…');
    const photos = [];
    try {
      for (const file of files) {
        photos.push(await compressPhoto(file));
        if (!form.isConnected) return;
      }
    } catch {
      if (form.isConnected) toast('Не удалось открыть фото. Выберите другой файл.');
      setSaving();
      return;
    }
    if (!dialog.open || !form.isConnected) return;

    const saved = await updateCatalog((draft, actor) => {
      if (actor.role !== 'admin' || !dialog.open || !form.isConnected) return 'Войдите как администратор.';
      const index = car ? draft.cars.findIndex(item => item.id === id) : -1;
      if (car && index < 0) return 'Объявление уже удалено.';
      if (car && draft.cars[index].revision !== car.revision) return 'Объявление изменилось. Откройте его заново.';

      const next = {
        ...car,
        ...fields,
        id: carId,
        revision: (car?.revision ?? 0) + 1
      };
      if (photos.length || photoPositions !== undefined) {
        const updatedPhotos = photos.length ? photos : savedPhotos.map(({ src }) => src);
        next.image = updatedPhotos[0] || '';
        next.images = updatedPhotos.slice(1);
      }

      if (car) draft.cars[index] = next;
      else draft.cars.unshift(next);
    }, { action: 'save-car', id: carId, revision: car?.revision ?? null, create: !car, fields, photos, photoPositions });

    if (saved) {
      closeModal();
      toast(car ? 'Изменения сохранены' : 'Объявление добавлено');
    } else {
      setSaving();
    }
  };
}

async function deleteCar(id) {
  const car = findCar(id);
  if (!car || session.role !== 'admin') return;
  const warning = findReservation(id) ? '\nБронирование этого автомобиля будет отменено.' : '';
  if (!window.confirm(`Удалить объявление «${carName(car)}»?${warning}`)) return;

  const saved = await updateCatalog((draft, actor) => {
    if (actor.role !== 'admin') return 'Войдите как администратор.';
    if (!draft.cars.some(item => item.id === id)) return 'Объявление уже удалено.';
    draft.cars = draft.cars.filter(item => item.id !== id);
    draft.favorites = draft.favorites.filter(favorite => favorite !== id);
    draft.reservations = draft.reservations.filter(reservation => reservation.carId !== id);
  }, { action: 'delete-car', id });
  if (saved) {
    if (detailId === id) closeModal();
    toast('Объявление удалено');
  }
}

async function toggleFavorite(id) {
  if (!findCar(id)) return;
  const saved = await updateCatalog(draft => {
    if (!sharedMode && !draft.cars.some(car => car.id === id)) return 'Объявление больше недоступно.';
    if (draft.favorites.includes(id)) draft.favorites = draft.favorites.filter(favorite => favorite !== id);
    else draft.favorites.push(id);
  });
  if (saved) {
    toast(catalog.favorites.includes(id) ? 'Добавлено в избранное' : 'Удалено из избранного');
    (grid.querySelector(`[data-action="favorite"][data-id="${CSS.escape(id)}"]`) || byId('catalogTitle'))
      .focus({ preventScroll: true });
  }
}

async function importCars() {
  if (!sharedMode || session.role !== 'admin') return;
  const cars = carsAvailableForImport();
  if (!cars.length) return;
  const form = showModal('Перенос объявлений', '', `
    <form class="form">
      <p>Добавить в общий каталог объявления с фотографиями, сохранённые в этом браузере?</p>
      <button type="submit" class="btn orange">Перенести объявления</button>
    </form>
  `);
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    if (await updateCatalog(null, { action: 'import-cars', cars })) {
      if (form.isConnected) closeModal();
      toast('Объявления перенесены');
    } else {
      submit.disabled = false;
    }
  };
}

function openWheelForm() {
  const form = showModal('Подбор колёс', 'Оставьте контакты и параметры автомобиля', `
    <form class="form" id="wheelForm">
      <label>Марка и модель<input required name="car" placeholder="Например, Kia Rio"></label>
      <label>Размер, если знаете<input name="size" placeholder="Например, R16"></label>
      <label>Телефон<input type="tel" name="phone" required placeholder="+7 (___) ___-__-__"></label>
      <button class="btn" type="submit">Отправить запрос</button>
    </form>
  `);
  form.onsubmit = event => {
    event.preventDefault();
    closeModal();
    toast('Запрос на подбор сохранён в демо-режиме');
  };
}

const actions = {
  details: openDetails,
  book: openBooking,
  favorite: toggleFavorite,
  cart: () => showView('cart'),
  confirm: openReservationConfirmation,
  cancel: cancelBooking,
  edit: openCarForm,
  delete: deleteCar
};

document.addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (button) actions[button.dataset.action]?.(button.dataset.id);
});

byId('loginOpen').onclick = async () => {
  if (session.role === 'guest') openLogin();
  else if (sharedMode ? await updateCatalog(null, { action: 'logout' }) : saveSession({ role: 'guest' })) {
    toast('Вы вышли из аккаунта');
  }
};
byId('addCarOpen').onclick = () => openCarForm();
byId('importCars').onclick = importCars;
byId('favoriteTop').onclick = () => showView('favorites');
byId('favoriteBottom').onclick = () => showView('favorites');
byId('cartOpen').onclick = () => showView('cart');
byId('backToCatalog').onclick = () => showView('catalog');
byId('wheelAsk').onclick = openWheelForm;
document.querySelectorAll('a[href="#catalog"]').forEach(link => {
  link.addEventListener('click', () => showView('catalog', false));
});

byId('modalClose').onclick = closeModal;
dialog.addEventListener('cancel', event => {
  event.preventDefault();
  closeModal();
});
dialog.addEventListener('click', event => {
  if (event.target !== dialog) return;
  const bounds = dialog.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right
    || event.clientY < bounds.top || event.clientY > bounds.bottom) closeModal();
});

search.addEventListener('input', render);
numericFilters.forEach(input => input.addEventListener('input', render));
selects.forEach(select => select.addEventListener('change', render));
byId('clearFilters').onclick = () => {
  search.value = '';
  numericFilters.forEach(input => input.value = '');
  selects.forEach(select => select.selectedIndex = 0);
  render();
};

window.addEventListener('storage', event => {
  if (sharedMode || (event.key !== null && event.key !== sessionKey)) return;
  const next = readSession();
  if (next.role !== session.role || next.buyer !== session.buyer) closeModal();
  session = next;
  if (view === 'cart' && session.role !== 'client') view = 'catalog';
  render();
});

if (catalogChanges) catalogChanges.onmessage = refreshCatalog;
if (sharedMode || !catalogChanges) window.addEventListener('focus', refreshCatalog);
if (sharedMode) {
  setInterval(() => {
    if (view === 'cart' && !document.hidden && !dialog.open) refreshCatalog(false);
  }, 5000);
}

for (const [field, select] of Object.entries(specFilters)) {
  for (const option of specChoices[field]) select.add(new Option(option, option));
}
for (let year = currentYear; year >= 1990; year--) {
  yearFrom.add(new Option(year, year));
  yearTo.add(new Option(year, year));
}
refreshCatalog();
