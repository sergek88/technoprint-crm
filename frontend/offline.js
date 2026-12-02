// ═══════════════════════════════════════════════════════════════════
// offline.js — оффлайн-режим ТехноПринт CRM
// • Очередь записей (IndexedDB outbox) с временными отрицательными id
// • Автосинхронизация, как только сервер снова отвечает (по порядку, с подстановкой temp→real id)
// • Ровно один отправитель очереди на устройство (Web Locks) — без задвоения при двух вкладках
// • Устойчивость к частичной синхронизации (persistent idmap) и к потере ответа (X-Op-Id идемпотентность)
// • Офлайн-справочник (/api/offline/snapshot): поиск картриджа/клиента/товара, подсказка цены
//   и «пустые» карточки строятся на устройстве, когда сервер недоступен
// • Оптимистичный UI — патч кэша карточек (тот же кэш, что наполняет Service Worker)
// ═══════════════════════════════════════════════════════════════════
window.TP = (function () {
    const API = location.origin;
    const TOKEN_KEY = 'tp_token';
    const API_CACHE = 'tp-api';
    const SNAP_PATH = '/api/offline/snapshot';
    const SNAP_MAX_AGE = 10 * 60 * 1000;       // справочник старше 10 мин — обновить при связи
    const TICK_MS = 20000;                      // проверка связи / досылка очереди
    const DB_NAME = 'tp-offline', DB_VER = 1;
    const STORE_OUT = 'outbox', STORE_MAP = 'idmap';

    let _db = null, _inited = false;
    let _pending = 0, _syncing = false, _failed = [];
    let _reachable = true;   // сервер отвечает (navigator.onLine этого не знает: роутер жив, а интернета нет)
    let _map = {};   // idmap в памяти: temp(отрицательный) → real id (персистится в IndexedDB)
    let _snap = null;        // распакованный офлайн-справочник
    const _listeners = [];
    const _bc = ('BroadcastChannel' in window) ? new BroadcastChannel('tp-sync') : null;

    function isOnline() { return navigator.onLine && _reachable; }
    function emit() { _listeners.forEach(fn => { try { fn(state()); } catch (e) {} }); }
    function state() { return { online: isOnline(), pending: _pending, syncing: _syncing, failed: _failed.slice() }; }

    // ───────── IndexedDB ─────────
    function openDB() {
        return new Promise((resolve, reject) => {
            if (_db) return resolve(_db);
            const req = indexedDB.open(DB_NAME, DB_VER);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(STORE_OUT)) db.createObjectStore(STORE_OUT, { keyPath: 'seq', autoIncrement: true });
                if (!db.objectStoreNames.contains(STORE_MAP)) db.createObjectStore(STORE_MAP, { keyPath: 'temp' });
            };
            req.onsuccess = () => { _db = req.result; resolve(_db); };
            req.onerror = () => reject(req.error);
        });
    }
    async function tx(store, mode, fn) {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const t = db.transaction(store, mode);
            const s = t.objectStore(store);
            let out;
            const r = fn(s);
            if (r) r.onsuccess = () => { out = r.result; };
            t.oncomplete = () => resolve(out);
            t.onerror = () => reject(t.error);
            t.onabort = () => reject(t.error);
        });
    }
    const outAdd = (op) => tx(STORE_OUT, 'readwrite', s => s.add(op));
    const outAll = () => tx(STORE_OUT, 'readonly', s => s.getAll());
    const outDel = (seq) => tx(STORE_OUT, 'readwrite', s => s.delete(seq));
    const outPut = (op) => tx(STORE_OUT, 'readwrite', s => s.put(op));
    const outGet = (seq) => tx(STORE_OUT, 'readonly', s => s.get(seq));
    const outCount = () => tx(STORE_OUT, 'readonly', s => s.count());
    const mapAll = () => tx(STORE_MAP, 'readonly', s => s.getAll());
    const mapPut = (temp, real) => tx(STORE_MAP, 'readwrite', s => s.put({ temp, real }));
    async function reloadMap() { try { (await mapAll()).forEach(r => { _map[r.temp] = r.real; }); } catch (e) {} }

    // ───────── helpers ─────────
    function uuid() { return 'op-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2); }
    function nextTempId() {
        let n = Number(localStorage.getItem('tp_tempseq') || '0') - 1;
        localStorage.setItem('tp_tempseq', String(n));
        return n; // отрицательное
    }
    const isTemp = (v) => typeof v === 'number' && v < 0;
    // temp-id в URL — только целые сегменты пути «/-12» (не трогаем «-28» внутри дат и т.п.)
    function resolveUrl(url, map) {
        return url.replace(/\/(-\d+)(?=\/|$|\?)/g, (m, t) => { const r = map[Number(t)]; return r != null ? '/' + r : m; });
    }
    const urlHasTemp = (url) => /\/-\d+(\/|$|\?)/.test(url);
    // temp-id в телах встречаются ТОЛЬКО в полях-ссылках. Цены/кол-во не трогаем —
    // отрицательная цена не должна считаться temp-id или подменяться.
    const ID_LISTS = ['refill_ids', 'work_ids', 'sale_ids'];
    const ID_SCALARS = ['client_id', 'cartridge_id'];
    function resolveBody(obj, map) {
        if (!obj || typeof obj !== 'object') return obj;
        const o = { ...obj };
        for (const f of ID_LISTS) {
            if (Array.isArray(o[f])) o[f] = o[f].map(v => (isTemp(v) && map[v] != null) ? map[v] : v);
        }
        for (const f of ID_SCALARS) {
            if (isTemp(o[f]) && map[o[f]] != null) o[f] = map[o[f]];
        }
        return o;
    }
    function bodyHasTemp(obj) {
        if (!obj || typeof obj !== 'object') return false;
        return ID_LISTS.some(f => Array.isArray(obj[f]) && obj[f].some(isTemp)) || ID_SCALARS.some(f => isTemp(obj[f]));
    }
    // ссылки операции на temp-id: в URL / скалярных полях (правки самой сущности) …
    function urlRefs(op, tempId) { return new RegExp('/' + tempId + '(/|$|\\?)').test(op.url); }
    function bodyField(op) { try { return op.body ? JSON.parse(op.body) : null; } catch (e) { return null; } }
    function scalarRefs(op, tempId) { const b = bodyField(op); return !!b && ID_SCALARS.some(f => b[f] === tempId); }
    // … и в списках выписки (касса/счёт включают эту позицию)
    function listRefs(op, tempId) { const b = bodyField(op); return !!b && ID_LISTS.some(f => Array.isArray(b[f]) && b[f].includes(tempId)); }
    // temp-id из URL-сегментов и полей-ссылок тела
    function tempIdsOf(url, bodyObj) {
        const ids = [];
        url.replace(/\/(-\d+)(?=\/|$|\?)/g, (m, t) => { ids.push(Number(t)); return m; });
        if (bodyObj && typeof bodyObj === 'object') {
            for (const f of ID_SCALARS) if (isTemp(bodyObj[f])) ids.push(bodyObj[f]);
            for (const f of ID_LISTS) if (Array.isArray(bodyObj[f])) bodyObj[f].forEach(v => { if (isTemp(v)) ids.push(v); });
        }
        return ids;
    }
    function authHeaders(opId) {
        const h = { 'Content-Type': 'application/json' };
        const t = localStorage.getItem(TOKEN_KEY);
        if (t) h['Authorization'] = 'Bearer ' + t;
        if (opId) h['X-Op-Id'] = opId;
        return h;
    }
    // fetch с таймаутом — при «зависшем TLS» (ТСПУ) не виснем, а уходим в офлайн/кэш
    function fetchT(url, opts, ms) {
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new TypeError('timeout')), ms || 9000);
            fetch(url, opts).then(r => { clearTimeout(t); resolve(r); }, e => { clearTimeout(t); reject(e); });
        });
    }
    function isNetworkError(e) {
        return e instanceof TypeError || /Failed to fetch|NetworkError|Load failed|timeout/i.test(e && e.message || '');
    }
    const isGatewayDown = (status) => status === 502 || status === 503 || status === 504;
    function pushFailed(item) {
        if (_failed.some(f => f.url === item.url && f.detail === item.detail)) return;
        _failed.push(item);
        if (_failed.length > 50) _failed = _failed.slice(-50);
    }

    // ───────── связь с сервером ─────────
    function setReachable(ok) {
        if (ok === _reachable) return;
        _reachable = ok;
        emit();
        if (ok) { if (_pending > 0) flush(); else refreshSnapshot(false); }
    }
    // отметка от api(): GET прошёл по сети ('ok') или SW отдал кэш ('error'|'5xx'|'timeout')
    function noteNet(kind) {
        if (kind === 'ok') setReachable(true);
        else if (kind === 'error' || kind === '5xx') setReachable(false);
        // 'timeout' — медленная сеть или «зависшая» связь: решает быстрая проверка /health
        else if (kind === 'timeout') probeSoon();
    }
    // проверить связь «вскоре» (не чаще раза в 15 с) — когда запросы не падают, а виснут
    let _probeAt = 0;
    function probeSoon() {
        if (Date.now() - _probeAt < 15000) return;
        _probeAt = Date.now();
        probe().then(ok => { if (ok && _pending > 0) flush(); });
    }
    async function probe() {
        if (!navigator.onLine) { setReachable(false); return false; }
        try {
            const r = await fetchT(API + '/health?ts=' + Date.now(), { cache: 'no-store' }, 6000);
            setReachable(r.ok);
            return r.ok;
        } catch (e) { setReachable(false); return false; }
    }

    // ───────── cache (тот же, что у Service Worker) ─────────
    async function cacheGet(path) {
        try {
            const c = await caches.open(API_CACHE);
            const res = await c.match(API + path);
            if (!res) return null;
            return await res.json();
        } catch (e) { return null; }
    }
    async function cachePut(path, obj) {
        try {
            const c = await caches.open(API_CACHE);
            await c.put(API + path, new Response(JSON.stringify(obj), { headers: { 'Content-Type': 'application/json' } }));
        } catch (e) {}
    }

    const todayStr = () => new Date().toISOString().slice(0, 10);
    const lc = (s) => String(s || '').toLowerCase();
    const digitsOf = (s) => String(s || '').replace(/\D/g, '');
    const noLead0 = (d) => d.replace(/^0+/, '') || '0';
    const byName = (a, b) => String(a).localeCompare(String(b), 'ru');

    // ═════════ ОФЛАЙН-СПРАВОЧНИК ═════════
    // raw (с сервера, компактный) → объекты + индексы. Офлайн-созданные клиенты/картриджи
    // дописываются прямо в закэшированный raw — переживают перезагрузку страницы.
    function unpack(raw) {
        const s = { partial: !!raw.partial, clients: [], clientsById: {}, models: {}, carts: [], cartsById: {}, cartsByClient: {},
                    manual: {}, hist: {}, goods: [] };
        for (const r of raw.clients || []) {
            const c = { id: r[0], name: r[1] || '', client_type: r[2] || 'individual', full_name: r[3], inn: r[4], kpp: r[5], address: r[6] };
            c.lname = lc(c.name);
            s.clients.push(c); s.clientsById[c.id] = c;
        }
        for (const m of raw.models || []) s.models[m[0]] = m[1];
        for (const r of raw.cartridges || []) {
            const c = { id: r[0], barcode: r[1], client_id: r[2], model_id: r[3], is_eternal: !!r[4], is_china: !!r[5],
                        remark: r[6], count: r[7] || 0, last: r[8] || null, unbilled: r[9] || 0, last_price: r[10] ?? null };
            c.model = (c.model_id != null && s.models[c.model_id]) || r[11] || null;
            c.lbarcode = lc(c.barcode); c.bdigits = digitsOf(c.barcode); c.lmodel = lc(c.model);
            s.carts.push(c); s.cartsById[c.id] = c;
            (s.cartsByClient[c.client_id] = s.cartsByClient[c.client_id] || []).push(c);
        }
        for (const p of raw.price_manual || []) s.manual[p[0] + ':' + p[1]] = p[2];
        for (const p of raw.price_history || []) s.hist[p[0] + ':' + p[1]] = p[2];
        for (const g of raw.goods || []) s.goods.push({ id: g[0], code: g[1], name: g[2], category: g[3], unit: g[4], last_price: g[5] ?? null, lname: lc(g[2]), lcode: lc(g[1]) });
        s.cart_refs = raw.cart_refs || null;
        s.work_refs = raw.work_refs || null;
        return s;
    }
    async function loadSnapLocal() {
        if (_snap) return _snap;
        const raw = await cacheGet(SNAP_PATH);
        if (raw) _snap = unpack(raw);
        return _snap;
    }
    // скачать свежий справочник (только когда очередь пуста — иначе затрём офлайн-созданное)
    async function refreshSnapshot(force) {
        if (!isOnline() || _pending > 0) return false;
        const last = Number(localStorage.getItem('tp_snap_ts') || 0);
        if (!force && _snap && Date.now() - last < SNAP_MAX_AGE) return false;
        if (refreshSnapshot._busy) return false;
        refreshSnapshot._busy = true;
        try {
            const r = await fetchT(API + SNAP_PATH, { headers: authHeaders(), cache: 'no-store' }, 45000);
            if (!r.ok) return false;
            const raw = await r.json();
            if (!raw || !Array.isArray(raw.cartridges)) return false;
            if (_pending > 0) return false;   // пока качали — появилась офлайн-запись
            await cachePut(SNAP_PATH, raw);
            _snap = unpack(raw);
            localStorage.setItem('tp_snap_ts', String(Date.now()));
            return true;
        } catch (e) { return false; }
        finally { refreshSnapshot._busy = false; }
    }
    async function snapMutate(fn) {
        const raw = (await cacheGet(SNAP_PATH)) || { v: 1, partial: true, clients: [], models: [], cartridges: [], price_manual: [], price_history: [], goods: [] };
        fn(raw);
        await cachePut(SNAP_PATH, raw);
        _snap = unpack(raw);
    }

    // ── поиск по справочнику: повторяет логику серверных эндпоинтов ──
    function cartRow(c) {
        const cl = _snap.clientsById[c.client_id];
        return { cartridge_id: c.id, barcode: c.barcode, client_id: c.client_id, client: cl ? cl.name : '—',
                 model: c.model, count: c.count, unbilled: c.unbilled, has_unbilled: c.unbilled > 0,
                 is_eternal: c.is_eternal, is_china: c.is_china, last_date: c.last, _offline: true };
    }
    function searchCarts(q, limit) {
        q = (q || '').trim(); if (!q) return [];
        const ql = lc(q), dg = digitsOf(q);
        const hit = _snap.carts.filter(c => {
            if (c.lbarcode.includes(ql) || c.lmodel.includes(ql)) return true;
            const cl = _snap.clientsById[c.client_id];
            if (cl && cl.lname.includes(ql)) return true;
            return !!dg && c.bdigits.includes(dg);
        });
        // как в Postgres: ORDER BY last DESC (NULLS FIRST)
        hit.sort((a, b) => (a.last === b.last) ? 0 : (a.last == null ? -1 : b.last == null ? 1 : (a.last < b.last ? 1 : -1)));
        return hit.slice(0, limit || 60).map(cartRow);
    }
    function byBarcode(code) {
        const dg = digitsOf(code); if (!dg) return [];
        const target = noLead0(dg);
        let rows = _snap.carts.filter(c => c.bdigits && noLead0(c.bdigits) === target);
        if (!rows.length) rows = _snap.carts.filter(c => c.bdigits.includes(dg)).sort((a, b) => byName(a.barcode, b.barcode));
        return rows.slice(0, 10).map(c => {
            const cl = _snap.clientsById[c.client_id];
            return { cartridge_id: c.id, barcode: c.barcode, client_id: c.client_id, model_id: c.model_id, model: c.model, client: cl ? cl.name : null };
        });
    }
    function cartClients(q) {
        q = (q || '').trim();
        const ql = lc(q), dg = digitsOf(q);
        let list;
        if (q) {
            const viaCart = new Set(_snap.carts.filter(c => c.lbarcode.includes(ql) || (dg && c.bdigits.includes(dg))).map(c => c.client_id));
            list = _snap.clients.filter(c => c.lname.includes(ql) || viaCart.has(c.id));
        } else {
            list = _snap.clients.filter(c => (_snap.cartsByClient[c.id] || []).length);
        }
        return list.sort((a, b) => byName(a.name, b.name)).slice(0, 80).map(c => {
            const carts = _snap.cartsByClient[c.id] || [];
            return { client_id: c.id, client: c.name, cartridges: carts.length,
                     unbilled: carts.reduce((s, x) => s + (x.unbilled || 0), 0), _offline: true };
        });
    }
    function plainClients(q, countKey) {
        const ql = lc((q || '').trim()); if (!ql) return [];
        return _snap.clients.filter(c => c.lname.includes(ql)).sort((a, b) => byName(a.name, b.name)).slice(0, 80)
            .map(c => ({ client_id: c.id, client: c.name, [countKey]: 0, unbilled: 0, _offline: true }));
    }
    function goodsCatalog(q) {
        const ql = lc((q || '').trim());
        const list = ql ? _snap.goods.filter(g => g.lname.includes(ql) || g.lcode.includes(ql)) : _snap.goods;
        return list.slice().sort((a, b) => byName(a.name, b.name)).slice(0, 40)
            .map(g => ({ id: g.id, code: g.code, name: g.name, category: g.category, unit: g.unit, last_price: g.last_price }));
    }
    // ручная (прайс) → история → (для восстановления) базовая заправка; как _effective_price
    function suggestPrice(modelId, specId) {
        if (!modelId) return { price: null, source: null };
        const k = (s) => modelId + ':' + s;
        if (_snap.manual[k(specId)] != null) return { price: _snap.manual[k(specId)], source: 'manual' };
        if (_snap.hist[k(specId)] != null) return { price: _snap.hist[k(specId)], source: 'auto' };
        if (specId !== 1) {
            if (_snap.manual[k(1)] != null) return { price: _snap.manual[k(1)], source: 'base' };
            if (_snap.hist[k(1)] != null) return { price: _snap.hist[k(1)], source: 'base' };
        }
        return { price: null, source: null };
    }
    const STUB_NOTE = 'Нет связи: история появится, когда вернётся интернет';
    function cartCardStub(cid) {
        const c = _snap.cartsById[cid]; if (!c) return null;
        const cl = _snap.clientsById[c.client_id];
        return {
            single: true, client_id: c.client_id, client: cl ? cl.name : '—',
            client_type: cl ? cl.client_type : null, client_inn: cl ? cl.inn : null,
            cartridge_id: c.id, barcode: c.barcode, model: c.model, model_id: c.model_id, model_norm: null,
            is_eternal: c.is_eternal, is_china: c.is_china, remark: c.remark,
            stats: { count: c.count, total_sum: 0, avg_price: null, last_date: c.last, last_price: c.last_price,
                     last_spec_type: null, last_spec_type_id: null, avg_interval_days: null, days_since_last: null,
                     predicted_next_date: null, due: 'none', defect_open: null },
            refills: [],
            cartridges: [{ id: c.id, barcode: c.barcode, model: c.model, model_id: c.model_id, last_price: c.last_price }],
            unbilled: 0, _offline_stub: STUB_NOTE,
        };
    }
    function clientCartStub(id) {
        const cl = _snap.clientsById[id]; if (!cl) return null;
        const carts = (_snap.cartsByClient[id] || []).slice().sort((a, b) => byName(a.barcode || '', b.barcode || ''));
        return { client_id: id, client: cl.name, refills: [],
                 cartridges: carts.map(c => ({ id: c.id, barcode: c.barcode, model: c.model, model_id: c.model_id, last_price: c.last_price })),
                 unbilled: 0, _offline_stub: STUB_NOTE };
    }
    function clientStub(id, listKey) {
        const cl = _snap.clientsById[id]; if (!cl) return null;
        return { client_id: id, client: cl.name, [listKey]: [], unbilled: 0, _offline_stub: STUB_NOTE };
    }

    // пути, которые без связи лучше считать на устройстве, чем брать устаревший кэш точного запроса
    // (после офлайн-заведения картриджа старый кэш «не найдено» по этому коду врал бы)
    const LOCAL_FIRST = ['/api/cartridges/search', '/api/cartridges/by-barcode', '/api/cartridges/clients',
                         '/api/works/clients', '/api/goods/clients', '/api/goods/catalog', '/api/cartridges/suggest-price'];
    function isLocalFirst(path) { const p = path.split('?')[0]; return LOCAL_FIRST.includes(p); }

    // GET без связи: построить ответ из справочника. → данные | null (не можем)
    async function offlineGet(path, opts) {
        const persist = !(opts && opts.persist === false);
        if (!(await loadSnapLocal())) return null;
        const u = new URL(API + path);
        const p = u.pathname, sp = u.searchParams, q = sp.get('q') || '';
        // справочник ещё ни разу не скачивался (есть только офлайн-созданное) — не выдаём «ничего не найдено»
        if (_snap.partial && isLocalFirst(path)) return null;
        if (p === '/api/cartridges/search') return searchCarts(q, Number(sp.get('limit')) || 60);
        if (p === '/api/cartridges/by-barcode') return { matches: byBarcode(sp.get('code') || '') };
        if (p === '/api/cartridges/clients') return cartClients(q);
        if (p === '/api/works/clients') return plainClients(q, 'jobs');
        if (p === '/api/goods/clients') return plainClients(q, 'sales');
        if (p === '/api/goods/catalog') return goodsCatalog(q);
        if (p === '/api/cartridges/suggest-price') return suggestPrice(Number(sp.get('model_id')), Number(sp.get('spec_type_id')) || 1);
        if (p === '/api/documents' && sp.get('client_id')) return [];
        if (p === '/api/cartridges/refs') return _snap.cart_refs;
        if (p === '/api/works/refs') return _snap.work_refs;
        if (p === '/api/clients' && !sp.toString()) {
            return _snap.clients.map(c => ({ id: c.id, name: c.name, client_type: c.client_type, full_name: c.full_name,
                                             inn: c.inn, kpp: c.kpp, address: c.address, phone: null, notes: null }));
        }
        let m, stub = null;
        if ((m = p.match(/^\/api\/cartridges\/card\/(-?\d+)$/))) stub = cartCardStub(Number(m[1]));
        else if ((m = p.match(/^\/api\/cartridges\/client\/(-?\d+)$/))) stub = clientCartStub(Number(m[1]));
        else if ((m = p.match(/^\/api\/works\/client\/(-?\d+)$/))) stub = clientStub(Number(m[1]), 'jobs');
        else if ((m = p.match(/^\/api\/goods\/client\/(-?\d+)$/))) stub = clientStub(Number(m[1]), 'sales');
        if (stub) {
            // заготовку кладём в кэш — к ней будут дописываться офлайн-заправки/работы/товар
            const existing = await cacheGet(path);
            if (existing) return existing;
            if (persist) await cachePut(path, stub);
            return stub;
        }
        return null;
    }
    // GET с временным id, который сервер ещё не знает: сначала то, что лежит в кэше
    // (офлайн-счёт, офлайн-документ «на основании»), иначе — заготовка из справочника
    async function tempGet(path) {
        const cached = await cacheGet(path);
        if (cached != null) return cached;
        return await offlineGet(path);
    }
    // путь GET с temp-id: подставить реальный id, если он уже известен
    function resolveGetPath(path) {
        return resolveUrl(path, _map).replace(/([?&][a-z_]+_id=)(-\d+)/g, (m, k, t) => { const r = _map[Number(t)]; return r != null ? k + r : m; });
    }
    const pathHasTemp = (path) => /\/-\d+(\/|$|\?)|[?&][a-z_]+_id=-\d+/.test(path);

    // ───────── построение строк документа из карточки ─────────
    function refillItem(r) {
        let model = (r.model || ''); if (model.toLowerCase().startsWith('картридж')) model = model.slice('картридж'.length).trim();
        let base = r.spec_type || 'Заправка'; if (!base.toLowerCase().includes('картридж')) base += ' картриджа';
        let name = (base + ' ' + model).trim(); if (r.barcode) name += ' (' + r.barcode + ')';
        const price = Number(r.price) || 0;
        return { id: nextTempId(), kind: 'work', name, unit: 'шт', qty: 1, price, total: price };
    }
    function workItem(w) {
        const name = (w.title || '') + (w.device_label ? ' — ' + w.device_label : '');
        const price = Number(w.price) || 0;
        return { id: nextTempId(), kind: 'repair', name, unit: 'шт', qty: 1, price, total: price };
    }
    function saleItem(s) {
        const qty = Number(s.qty) || 1, price = Number(s.price) || 0;
        return { id: nextTempId(), kind: 'goods', name: s.name, unit: 'шт', qty, price, total: qty * price };
    }

    // пометить позиции выписанными/невыписанными в карточке + пересчитать unbilled
    function setBilled(card, listKey, ids, billed) {
        (card[listKey] || []).forEach(x => { if (ids.includes(x.id)) x.is_billed = billed; });
        card.unbilled = (card[listKey] || []).filter(x => !x.is_billed).length;
    }
    // карточка из кэша, а если её нет — заготовка из справочника (тоже в кэш)
    async function ensureCard(path) {
        const c = await cacheGet(path);
        if (c) return c;
        return await offlineGet(path);
    }
    const cartPath = (id) => '/api/cartridges/client/' + id;
    const cardPath = (id) => '/api/cartridges/card/' + id;
    const workPath = (id) => '/api/works/client/' + id;
    const goodsPath = (id) => '/api/goods/client/' + id;
    const docsPath = (id) => '/api/documents?client_id=' + id;

    // вернуть позиции в «невыписанные» (офлайн-счёт удалён до синхронизации)
    async function unbillCaches(clientId, body) {
        if (!body) return;
        const groups = [['refill_ids', 'refills', [cartPath(clientId)]], ['work_ids', 'jobs', [workPath(clientId)]], ['sale_ids', 'sales', [goodsPath(clientId)]]];
        for (const [f, listKey, paths] of groups) {
            const ids = body[f]; if (!Array.isArray(ids) || !ids.length) continue;
            const all = paths.slice();
            if (f === 'refill_ids') {
                const cc = await cacheGet(cartPath(clientId));
                const cids = new Set(((cc && cc.refills) || []).filter(r => ids.includes(r.id)).map(r => r.cartridge_id));
                cids.forEach(cid => all.push(cardPath(cid)));
            }
            for (const p of all) {
                const card = await cacheGet(p); if (!card) continue;
                setBilled(card, listKey, ids, false);
                await cachePut(p, card);
            }
        }
    }

    // ───────── оптимистичный патч кэша по типу операции ─────────
    async function applyOptimistic(meta, body, tempId, resp) {
        if (!meta || !meta.kind) return;
        const k = meta.kind;

        // refill-операции патчат И карточку клиента, И карточку картриджа (если открыта)
        const refillPaths = [cartPath(meta.clientId), meta.cartCardId ? cardPath(meta.cartCardId) : null].filter(Boolean);
        const eachRefillCard = async (mutate, ensure) => {
            for (const p of refillPaths) {
                const card = ensure ? await ensureCard(p) : await cacheGet(p); if (!card) continue;
                mutate(card);
                card.unbilled = (card.refills || []).filter(r => !r.is_billed).length;
                await cachePut(p, card);
            }
        };

        if (k === 'refill_add') {
            // карточку клиента создаём, даже если её не открывали: из неё строится офлайн-счёт/касса
            await eachRefillCard(card => (card.refills = card.refills || []).unshift({
                id: tempId, cartridge_id: body.__cid, barcode: meta.barcode || '', model: meta.model || '',
                date: (body.date || todayStr()), worker: meta.workerName || null, defect: null,
                worker_id: body.worker_id || null, defect_id: body.defect_id || null,
                spec_type: meta.specName || 'Заправка', spec_type_id: body.spec_type_id || 1,
                advice: body.advice || null, remark: body.remark || null,
                price: (body.price == null ? null : Number(body.price)), is_billed: false, _offline: true,
            }), true);
        } else if (k === 'refill_edit') {
            await eachRefillCard(card => {
                const r = (card.refills || []).find(x => x.id === meta.id); if (!r) return;
                if (body.date) r.date = body.date;
                if (body.spec_type_id != null) { r.spec_type_id = body.spec_type_id; r.spec_type = meta.specName || r.spec_type; }
                r.worker_id = body.worker_id || null; r.worker = meta.workerName || null;
                r.remark = body.remark || null; r.price = (body.price == null ? null : Number(body.price)); r._offline = true;
            });
        } else if (k === 'refill_del') {
            await eachRefillCard(card => { card.refills = (card.refills || []).filter(x => x.id !== meta.id); });
        } else if (k === 'client_add') {
            const row = [tempId, body.name || '', body.client_type || 'individual', body.full_name || null, body.inn || null, body.kpp || null, body.address || null];
            await snapMutate(raw => { (raw.clients = raw.clients || []).push(row); });
            const list = await cacheGet('/api/clients');
            if (Array.isArray(list)) { list.push({ id: tempId, name: body.name, client_type: body.client_type || 'individual', phone: body.phone || null, _offline: true }); await cachePut('/api/clients', list); }
        } else if (k === 'cart_add') {
            const bc = body.barcode || meta.barcode || null;
            await snapMutate(raw => {
                (raw.cartridges = raw.cartridges || []).push([tempId, bc || 'черновик', body.client_id, body.model_id || null, !!body.is_eternal, !!body.is_china,
                                                              body.remark || null, 0, null, 0, null, meta.model || body.model_name || null]);
            });
            const card = await cacheGet(cartPath(meta.clientId));
            if (card && !(card.cartridges || []).some(c => c.id === tempId)) {
                (card.cartridges = card.cartridges || []).push({ id: tempId, barcode: bc || 'черновик', model: meta.model || body.model_name || '', model_id: body.model_id || null, last_price: null, _offline: true });
                await cachePut(cartPath(meta.clientId), card);
            }
        } else if (k === 'cart_edit') {
            const card = await cacheGet(cardPath(meta.id));
            if (card) {
                if (body.barcode) card.barcode = body.barcode;
                if (body.model_id) { card.model_id = body.model_id; card.model = meta.model || card.model; }
                else if (body.model_name) { card.model_id = null; card.model = body.model_name; }
                if (body.client_id) { card.client_id = body.client_id; card.client = meta.clientName || card.client; }
                for (const f of ['is_eternal', 'is_china', 'remark']) if (body[f] !== undefined && body[f] !== null) card[f] = body[f];
                (card.cartridges || []).forEach(c => { if (c.id === meta.id) { c.barcode = card.barcode; c.model = card.model; c.model_id = card.model_id; } });
                await cachePut(cardPath(meta.id), card);
            }
            await snapMutate(raw => {
                const r = (raw.cartridges || []).find(x => x[0] === meta.id); if (!r) return;
                if (body.barcode) r[1] = body.barcode;
                if (body.client_id) r[2] = body.client_id;
                if (body.model_id) { r[3] = body.model_id; } else if (body.model_name) { r[3] = null; r[11] = body.model_name; }
                if (body.is_eternal != null) r[4] = !!body.is_eternal;
                if (body.is_china != null) r[5] = !!body.is_china;
                if (body.remark != null) r[6] = body.remark;
            });
        } else if (k === 'work_add') {
            const card = await ensureCard(workPath(meta.clientId)); if (!card) return;
            (card.jobs = card.jobs || []).unshift({
                id: tempId, title: body.title, device_label: body.device_label || null, date: body.date || todayStr(),
                worker: meta.workerName || null, worker_id: body.worker_id || null,
                price: (body.price == null ? null : Number(body.price)), remark: body.remark || null, is_billed: false, _offline: true,
            });
            card.unbilled = (card.jobs || []).filter(j => !j.is_billed).length;
            await cachePut(workPath(meta.clientId), card);
        } else if (k === 'work_edit') {
            const card = await cacheGet(workPath(meta.clientId)); if (!card) return;
            const w = (card.jobs || []).find(x => x.id === meta.id); if (!w) return;
            w.title = body.title; w.device_label = body.device_label || null; if (body.date) w.date = body.date;
            w.worker_id = body.worker_id || null; w.worker = meta.workerName || null;
            w.price = (body.price == null ? null : Number(body.price)); w.remark = body.remark || null; w._offline = true;
            await cachePut(workPath(meta.clientId), card);
        } else if (k === 'work_del') {
            const card = await cacheGet(workPath(meta.clientId)); if (!card) return;
            card.jobs = (card.jobs || []).filter(x => x.id !== meta.id);
            card.unbilled = (card.jobs || []).filter(j => !j.is_billed).length;
            await cachePut(workPath(meta.clientId), card);
        } else if (k === 'sale_add') {
            const card = await ensureCard(goodsPath(meta.clientId)); if (!card) return;
            (card.sales = card.sales || []).unshift({
                id: tempId, name: body.name, good_id: body.good_id || null, qty: Number(body.qty) || 1,
                price: (body.price == null ? null : Number(body.price)), date: body.date || todayStr(),
                remark: body.remark || null, is_billed: false, _offline: true,
            });
            card.unbilled = (card.sales || []).filter(s => !s.is_billed).length;
            await cachePut(goodsPath(meta.clientId), card);
        } else if (k === 'sale_edit') {
            const card = await cacheGet(goodsPath(meta.clientId)); if (!card) return;
            const s = (card.sales || []).find(x => x.id === meta.id); if (!s) return;
            s.name = body.name; s.qty = Number(body.qty) || 1; s.price = (body.price == null ? null : Number(body.price));
            if (body.date) s.date = body.date; s.remark = body.remark || null; s._offline = true;
            await cachePut(goodsPath(meta.clientId), card);
        } else if (k === 'sale_del') {
            const card = await cacheGet(goodsPath(meta.clientId)); if (!card) return;
            card.sales = (card.sales || []).filter(x => x.id !== meta.id);
            card.unbilled = (card.sales || []).filter(s => !s.is_billed).length;
            await cachePut(goodsPath(meta.clientId), card);
        } else if (k === 'cash' || k === 'invoice') {
            // позиции берём из карточки клиента и (если выписывали с карточки картриджа) из неё —
            // заготовка карточки клиента может не знать старых заправок
            const isWork = meta.client === 'work', isGoods = meta.client === 'goods';
            const listKey = isWork ? 'jobs' : isGoods ? 'sales' : 'refills';
            const paths = isWork ? [workPath(meta.clientId)] : isGoods ? [goodsPath(meta.clientId)]
                : [cartPath(meta.clientId), meta.cartCardId ? cardPath(meta.cartCardId) : null].filter(Boolean);
            const chosen = {};
            let mainCard = null;
            for (const p of paths) {
                const card = await cacheGet(p); if (!card) continue;
                if (!mainCard) mainCard = card;
                (card[listKey] || []).filter(x => meta.ids.includes(x.id)).forEach(x => { if (!chosen[x.id]) chosen[x.id] = x; });
                setBilled(card, listKey, meta.ids, true);
                await cachePut(p, card);
            }
            const items = meta.ids.map(id => chosen[id]).filter(Boolean).map(isWork ? workItem : isGoods ? saleItem : refillItem);
            if (k === 'invoice') {
                const total = items.reduce((sm, it) => sm + (Number(it.total) || 0), 0);
                let creq = {};
                const cl = (await cacheGet('/api/clients') || []).find(c => c.id === meta.clientId)
                    || (_snap && _snap.clientsById[meta.clientId]) || null;
                if (cl) creq = { full_name: cl.full_name, inn: cl.inn, kpp: cl.kpp, address: cl.address };
                const doc = {
                    id: tempId, doc_type: 'invoice', type_label: 'Счёт на оплату', number: null,
                    date: (body.date || todayStr()), client_id: meta.clientId, client: (mainCard && mainCard.client) || (cl && cl.name) || '',
                    total, is_paid: false, parent_id: null, order_id: null, note: null,
                    items, client_req: creq, children: [], _offline: true,
                };
                await cachePut('/api/documents/' + tempId, doc);
                const list = (await cacheGet(docsPath(meta.clientId))) || [];
                list.unshift({ id: tempId, doc_type: 'invoice', type_label: 'Счёт на оплату', number: null, date: doc.date, total, is_paid: false, order_id: null, _offline: true });
                await cachePut(docsPath(meta.clientId), list);
            }
        } else if (k === 'derive') {
            // акт/накладная/чек «на основании» счёта — копия позиций родителя
            const labels = { act: 'Акт выполненных работ', waybill: 'Товарная накладная', receipt: 'Товарный чек' };
            const parent = await cacheGet('/api/documents/' + meta.parentId);
            const items = parent ? (parent.items || []).map(it => ({ ...it, id: nextTempId() })) : [];
            const total = parent ? parent.total : items.reduce((s, it) => s + (Number(it.total) || 0), 0);
            const doc = {
                id: tempId, doc_type: meta.doc_type, type_label: labels[meta.doc_type] || meta.doc_type,
                number: null, date: (body.date || todayStr()),
                client_id: meta.clientId, client: parent ? parent.client : '',
                total, is_paid: parent ? parent.is_paid : false, parent_id: meta.parentId, order_id: null, note: null,
                items, client_req: parent ? (parent.client_req || {}) : {}, children: [], _offline: true,
            };
            await cachePut('/api/documents/' + tempId, doc);
            if (parent) {
                (parent.children = parent.children || []).push({ id: tempId, doc_type: meta.doc_type, type_label: doc.type_label, number: null });
                await cachePut('/api/documents/' + meta.parentId, parent);
            }
            const list = (await cacheGet(docsPath(meta.clientId))) || [];
            list.unshift({ id: tempId, doc_type: meta.doc_type, type_label: doc.type_label, number: null, date: doc.date, total, is_paid: doc.is_paid, order_id: null, _offline: true });
            await cachePut(docsPath(meta.clientId), list);
        } else if (k === 'doc_patch' || k === 'doc_item_add' || k === 'doc_item_del') {
            // изменения документа (оплата, дата, строки) — UI сам считает новое состояние и передаёт patch
            const patch = meta.patch || {};
            const dp = '/api/documents/' + meta.docId;
            const doc = await cacheGet(dp);
            if (doc) {
                Object.assign(doc, patch);
                if (k === 'doc_item_add' && tempId != null && Array.isArray(doc.items)) {
                    const it = doc.items.find(x => x._pendingTemp); if (it) { it.id = tempId; delete it._pendingTemp; }
                }
                await cachePut(dp, doc);
            }
            if (meta.clientId != null) {
                const list = await cacheGet(docsPath(meta.clientId));
                if (Array.isArray(list)) {
                    const row = list.find(x => x.id === meta.docId);
                    if (row) { for (const f of ['is_paid', 'total', 'date', 'order_id']) if (f in patch) row[f] = patch[f]; await cachePut(docsPath(meta.clientId), list); }
                }
            }
        } else if (k === 'doc_del') {
            if (meta.clientId != null) {
                const list = await cacheGet(docsPath(meta.clientId));
                const gone = new Set([meta.id].concat(meta._cancelledIds || []));
                if (Array.isArray(list)) await cachePut(docsPath(meta.clientId), list.filter(x => !gone.has(x.id)));
            }
            if (meta.parentId != null) {
                const parent = await cacheGet('/api/documents/' + meta.parentId);
                if (parent) { parent.children = (parent.children || []).filter(c => c.id !== meta.id); await cachePut('/api/documents/' + meta.parentId, parent); }
            }
            for (const b of (meta._cancelledBodies || [])) await unbillCaches(meta.clientId, b);
        }
    }

    // ───────── публичное: записать (онлайн-попытка или очередь) ─────────
    // opts: { method, body(JSON string), offline: {kind, ...meta} }
    async function write(path, opts) {
        const method = (opts.method || 'POST').toUpperCase();
        const opId = uuid();
        // подставить уже известные temp→real (idmap) — на случай действий с офлайн-сущностью
        const rurl = resolveUrl(path, _map);
        const rbodyObj = opts.body ? resolveBody(JSON.parse(opts.body), _map) : null;
        const stillTemp = urlHasTemp(rurl) || (rbodyObj && bodyHasTemp(rbodyObj));
        // онлайн-путь только если очередь ПУСТА — иначе нарушим FIFO-порядок по этой же сущности;
        // и только если сервер недавно отвечал — иначе сразу в очередь, без 9-секундного ожидания
        const queueEmpty = (await outCount()) === 0;
        if (isOnline() && !stillTemp && queueEmpty) {
            try {
                const res = await fetchT(API + rurl, { method, headers: authHeaders(opId), body: rbodyObj != null ? JSON.stringify(rbodyObj) : opts.body });
                if (res.status === 401) { localStorage.removeItem(TOKEN_KEY); location.href = '/login.html'; return null; }
                // 502/503/504 — сервер перезапускается/недоступен: не ошибка пользователя, кладём в очередь
                if (isGatewayDown(res.status)) throw new TypeError('gateway ' + res.status);
                if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.detail || 'Ошибка сервера'); }
                setReachable(true);
                flush();   // онлайн прошло — заодно дослать очередь
                if (res.status === 204) return null;
                return await res.json().catch(() => ({}));
            } catch (e) {
                if (!isNetworkError(e)) throw e;   // настоящая ошибка сервера — наверх
                if (/timeout/i.test(e.message || '')) probeSoon(); else setReachable(false);
                // сеть отвалилась/зависла → в очередь с тем же X-Op-Id: если запрос всё-таки дошёл,
                // сервер не выполнит его второй раз. Помечаем «отправлялась» — такую операцию нельзя
                // молча отменить, она могла уже выполниться.
                return await queue(path, opts, opId, true);
            }
        }
        return await queue(path, opts, opId, false);
    }

    // монопольный доступ к очереди (тот же замок, что у отправки) — для отмены операций
    function withOutboxLock(fn) {
        if (navigator.locks && navigator.locks.request) return navigator.locks.request('tp-outbox-flush', fn);
        return fn();
    }

    // Удаление сущности, созданной без связи. Отменяем ЛОКАЛЬНО только то, что точно не уходило
    // на сервер; иначе → null (удаление пойдёт в очередь и выполнится по-настоящему после отправки).
    async function cancelTemp(meta, body) {
        await reloadMap();
        if (_map[meta.id] != null) return null;                       // уже на сервере
        const ops = await outAll();
        const producer = ops.find(o => o.produces === meta.id);
        if (!producer) throw new Error('Это создано без связи и ещё не готово к изменению — повторите, когда появится интернет');
        if (producer.sent) return null;                                // могло уже выполниться на сервере
        // позиция уже в кассе/счёте — как и сервер, не даём удалить её из-под документа
        if (['refill_del', 'work_del', 'sale_del'].includes(meta.kind) && ops.some(o => o !== producer && listRefs(o, meta.id))) {
            throw new Error('Позиция уже выписана (касса или счёт) — сначала удалите документ');
        }
        // producer + всё, что ссылается на отменяемые id через URL/скаляры (правки, акт «на основании», оплата…)
        const ids = new Set([meta.id]); const cancel = new Set([producer.seq]);
        for (let changed = true; changed;) {
            changed = false;
            for (const o of ops) {
                if (cancel.has(o.seq)) continue;
                if ([...ids].some(t => urlRefs(o, t) || scalarRefs(o, t))) {
                    cancel.add(o.seq); if (o.produces != null) ids.add(o.produces); changed = true;
                }
            }
        }
        const victims = ops.filter(o => cancel.has(o.seq));
        if (victims.some(o => o.sent)) return null;                    // что-то уже ушло — удалим по-настоящему
        const cancelledBodies = [], cancelledIds = [];
        for (const o of victims) {
            const b = bodyField(o); if (b) cancelledBodies.push(b);
            if (o.produces != null) cancelledIds.push(o.produces);
            await outDel(o.seq);
        }
        try { await applyOptimistic({ ...meta, _cancelledBodies: cancelledBodies, _cancelledIds: cancelledIds }, body || {}, null, null); } catch (e) {}
        _pending = await outCount(); emit(); broadcast();
        return { ok: true, _offline: true, cancelled: true };
    }

    // нельзя ставить в очередь операцию над temp-id, который никто не создаёт (строки офлайн-счёта и т.п.):
    // при отправке она не нашла бы настоящий id и пропала бы
    async function assertResolvable(path, bodyObj) {
        const ids = tempIdsOf(path, bodyObj).filter(t => _map[t] == null);
        if (!ids.length) return;
        await reloadMap();
        const ops = await outAll();
        for (const t of ids) {
            if (_map[t] != null) continue;
            if (!ops.some(o => o.produces === t)) {
                throw new Error('Это создано без связи и ещё не отправлено — изменить можно, когда появится интернет');
            }
        }
    }

    const CREATES = ['refill_add', 'work_add', 'sale_add', 'cart_add', 'client_add', 'invoice', 'derive', 'doc_item_add'];

    async function queue(path, opts, opId, attempted) {
        const meta = opts.offline || null;
        const body = opts.body ? JSON.parse(opts.body) : null;

        if (meta && /_del$/.test(meta.kind) && isTemp(meta.id)) {
            const r = await withOutboxLock(() => cancelTemp(meta, body));
            if (r) return r;
            // иначе — обычная очередь: URL с temp-id разрешится, когда producer повторно отправится
        } else {
            await assertResolvable(path, body);
        }

        // finalize одного и того же документа не дублируем в очереди (сервер всё равно идемпотентен)
        if (meta && meta.kind === 'finalize') {
            try {
                const ops = await outAll();
                if (ops.some(o => o.url === path && o.method === method0(opts))) return { ok: true, already: true, _offline: true };
            } catch (e) {}
        }

        const creates = meta && CREATES.includes(meta.kind);
        const tempId = creates ? nextTempId() : null;
        // для add-операций сохраним cartridge_id в body (для патча карточки)
        if (meta && meta.kind === 'refill_add' && body) body.__cid = meta.cartridgeId;
        const op = { method: method0(opts), url: path, body: body ? JSON.stringify(stripPrivate(body)) : null, opId, produces: tempId,
                     ts: Date.now(), kind: meta ? meta.kind : 'generic', sent: !!attempted };
        await outAdd(op);
        _pending = await outCount(); emit(); broadcast();
        try { await applyOptimistic(meta, body || {}, tempId, null); } catch (e) { console.warn('optimistic', e); }
        if (navigator.onLine) flush();   // вдруг связь уже есть — сразу дослать
        return synthetic(meta, tempId, body || {});
    }
    const method0 = (opts) => (opts.method || 'POST').toUpperCase();
    function stripPrivate(body) { const b = { ...body }; delete b.__cid; return b; }

    function synthetic(meta, tempId, body) {
        const k = meta && meta.kind;
        if (k === 'cash') return { ok: true, order_id: tempId, _offline: true };
        if (k === 'invoice' || k === 'derive' || k === 'refill_add' || k === 'work_add' || k === 'sale_add') return { ok: true, id: tempId, _offline: true };
        if (k === 'cart_add') return { ok: true, id: tempId, barcode: body.barcode || (meta && meta.barcode) || 'черновик', model_id: body.model_id || null, model: (meta && meta.model) || body.model_name || null, created_model: false, _offline: true };
        if (k === 'client_add') return { ok: true, id: tempId, name: body.name, client_type: body.client_type || 'individual', phone: body.phone || null, _offline: true };
        if (k === 'doc_item_add') return { ok: true, item_id: tempId, _offline: true };
        if (k === 'finalize') return { ok: true, already: false, _offline: true };
        return { ok: true, _offline: true };
    }

    // ───────── синхронизация очереди ─────────
    // Отправитель ровно один: флаг ставится СИНХРОННО (до любого await), а между вкладками —
    // Web Lock. Раньше init() вызывался дважды и две отправки шли одновременно → задвоение.
    function flush() {
        if (_syncing || !navigator.onLine) return Promise.resolve();
        _syncing = true;
        const run = async () => {
            let resolved = null;
            try {
                if (navigator.locks && navigator.locks.request) {
                    await navigator.locks.request('tp-outbox-flush', { ifAvailable: true }, async (lock) => {
                        if (lock) resolved = await flushInner();
                    });
                } else {
                    resolved = await flushInner();
                }
            } catch (e) { console.warn('flush', e); }
            finally {
                _syncing = false;
                try { _pending = await outCount(); } catch (e) {}
                emit();
            }
            if (resolved) {
                broadcast(resolved);
                window.dispatchEvent(new CustomEvent('tp-synced', { detail: { resolved } }));
                if (_pending === 0) refreshSnapshot(true);
            }
        };
        return run();
    }

    async function flushInner() {
        if ((await outCount()) === 0) return null;
        emit();
        await reloadMap();   // другая вкладка могла разрешить temp-id
        const resolved = {};   // temp→real, разрешённые в этом проходе (для afterSync)
        let progressed = false; // хоть одна операция реально обработана сервером (или снята)
        const seqs = (await outAll()).map(o => o.seq); // по возрастанию seq
        for (const seq of seqs) {
            const op = await outGet(seq);
            if (!op) continue;            // операцию успели отменить (удаление офлайн-записи) — не отправляем
            const url = resolveUrl(op.url, _map);
            const bodyObj = op.body ? resolveBody(JSON.parse(op.body), _map) : undefined;
            // «Мёртвая» зависимость: temp остался неразрешённым, хотя producer (раньше по seq)
            // уже обработан и ОТКЛОНЁН сервером навсегда (4xx). НЕ виснем (break), а убиваем операцию.
            if (urlHasTemp(url) || (bodyObj && bodyHasTemp(bodyObj))) {
                await outDel(op.seq); progressed = true;
                pushFailed({ url: op.url, detail: 'Родительская операция отклонена сервером — действие отменено', ts: Date.now() });
                _pending = await outCount(); emit();
                continue;
            }
            const body = bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined;
            if (!op.sent) { op.sent = true; await outPut(op); }   // с этого момента молча отменять нельзя
            let res;
            try {
                res = await fetchT(API + url, { method: op.method, headers: authHeaders(op.opId), body });
            } catch (e) {   // сеть снова пропала/зависла → стоп, очередь сохранится
                if (/timeout/i.test(e && e.message || '')) probeSoon(); else setReachable(false);
                break;
            }
            if (res.status === 401) { localStorage.removeItem(TOKEN_KEY); location.href = '/login.html'; return null; }
            if (isGatewayDown(res.status)) {
                // сервер недоступен/перезапускается — НЕ ошибка операции: попыток не считаем, ждём связи
                setReachable(false);
                break;
            }
            setReachable(true);
            let data = {}; try { data = await res.json(); } catch (e) {}
            if (res.ok) {
                if (op.produces != null) {
                    const real = data && (data.id != null ? data.id : data.item_id != null ? data.item_id : data.order_id);
                    if (real != null) { _map[op.produces] = real; resolved[op.produces] = real; await mapPut(op.produces, real); }
                }
                await outDel(op.seq); progressed = true;
            } else if (res.status >= 500) {
                // 500 — сбой именно на этой операции. Повторим позже с тем же X-Op-Id.
                // «Ядовитую» отбраковываем не по числу попыток (раз в 20 с это 2 минуты), а через 30 минут.
                op.tries = (op.tries || 0) + 1;
                op.firstFail = op.firstFail || Date.now();
                if (op.tries >= 6 && Date.now() - op.firstFail > 30 * 60 * 1000) {
                    await outDel(op.seq); progressed = true;
                    pushFailed({ url, detail: 'Сервер не принял после нескольких попыток: ' + ((data && data.detail) || ('HTTP ' + res.status)), ts: Date.now() });
                    _pending = await outCount(); emit();
                    continue;
                }
                if (await outGet(op.seq)) await outPut(op);  // сохранить счётчик попыток (если её не отменили)
                break;             // остановимся, повторим позже (порядок важен)
            } else {
                // 4xx — постоянный отказ: операция мертва, убираем, чтобы не зациклить.
                // Зависимые от неё (по temp-id) на своём шаге попадут в ветку «мёртвой зависимости».
                await outDel(op.seq); progressed = true;
                pushFailed({ url, detail: (data && data.detail) || ('HTTP ' + res.status), ts: Date.now() });
            }
            _pending = await outCount(); emit();
        }
        // неудачная попытка (сети нет) — НЕ событие синхронизации: иначе экран перечитывался бы
        // на каждой попытке и подменял карточку, которую пользователь уже успел открыть
        return progressed ? resolved : null;
    }

    // другие вкладки этого устройства: обновить счётчик очереди и temp→real после чужой отправки
    function broadcast(resolved) { try { if (_bc) _bc.postMessage({ resolved: resolved || null }); } catch (e) {} }
    if (_bc) _bc.onmessage = async (ev) => {
        try { _pending = await outCount(); } catch (e) {}
        await reloadMap();
        _snap = null; await loadSnapLocal();
        emit();
        const resolved = ev && ev.data && ev.data.resolved;
        if (resolved) window.dispatchEvent(new CustomEvent('tp-synced', { detail: { resolved } }));
    };

    // ───────── фоновая проверка: связь вернулась → дослать очередь ─────────
    async function tick() {
        if (!navigator.onLine) { setReachable(false); return; }
        if (_pending > 0) {
            // не верим флагу: при «зависшей» связи он мог остаться «онлайн»
            if (await probe()) flush();
        } else if (!_reachable) {
            await probe();
        } else {
            refreshSnapshot(false);
        }
    }

    // ───────── init ─────────
    async function init() {
        if (_inited) return;
        _inited = true;
        try { _pending = await outCount(); } catch (e) { _pending = 0; }
        await reloadMap();
        await loadSnapLocal();
        window.addEventListener('online', () => { emit(); probe().then(ok => { if (ok) flush(); }); });
        window.addEventListener('offline', () => { setReachable(false); emit(); });
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') tick(); });
        setInterval(tick, TICK_MS);
        emit();
        if (navigator.onLine && _pending > 0) flush();
        else refreshSnapshot(false);
    }

    return {
        init, write, flush, probe,
        state, onChange: (fn) => { _listeners.push(fn); },
        isTemp, clearFailed: () => { _failed = []; emit(); },
        pendingCount: () => _pending,
        isOnline, noteNet,
        offlineGet, tempGet, isLocalFirst, resolveGetPath, pathHasTemp,
        refreshSnapshot, loadSnapLocal,
        resolvedId: (t) => _map[t],
        hasProducer: async (t) => _map[t] != null || (await outAll()).some(o => o.produces === t),
    };
})();
