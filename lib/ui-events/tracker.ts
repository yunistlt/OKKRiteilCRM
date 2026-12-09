/**
 * Журнал действий в интерфейсе — сторона браузера.
 *
 * Что ловим (см. UI_EVENT_TYPES): уход с экрана и время на нём, щелчки по
 * элементам, «злые» щелчки (3+ в одно место за секунду), «мёртвые» щелчки
 * (на экране после щелчка ничего не изменилось), брошенные формы (вводил и
 * ушёл, ничего не сохранив), ошибки скрипта и ошибки нашего API.
 *
 * Чего НЕ пишем: значения полей ввода. Только подпись элемента.
 *
 * Нагрузка (закон CLAUDE.md «Нагрузка — проверять до выкатки»): события копятся
 * в памяти и уходят пачкой раз в 30 с, только пока вкладка видима, и сразу —
 * когда пачка набрала 50 или вкладку прячут/закрывают. При ~15 людях это
 * не больше ~30 запросов в минуту на весь сервис; пустую пачку не шлём.
 */
import {
    normalizeUiPath,
    UI_EVENTS_ENDPOINT,
    UI_EVENTS_MAX_BATCH,
    UI_EVENTS_TARGET_MAX,
    type UiEventInput,
    type UiEventType,
} from './shared';

const FLUSH_INTERVAL_MS = 30_000;
const FLUSH_AT_SIZE = 50;
const QUEUE_CAP = 500;

const RAGE_WINDOW_MS = 1000;
const RAGE_CLICKS = 3;
const RAGE_RADIUS_PX = 30;

/** Сколько ждём реакции экрана на щелчок, прежде чем назвать его «мёртвым». */
const DEAD_CLICK_WAIT_MS = 1000;
/** Ошибок одной вкладки больше не пишем: зациклившаяся ошибка забьёт журнал. */
const ERRORS_PER_SESSION = 20;

const SESSION_KEY = 'okk.ui-events.sid';

const INTERACTIVE_SELECTOR = [
    'button', 'a[href]', 'input', 'select', 'textarea', 'summary', 'label',
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
    '[role="option"]', '[role="checkbox"]', '[role="switch"]', '[contenteditable="true"]',
].join(',');

/** Щелчок по полю ввода — это фокус, а не действие: «мёртвым» он не бывает. */
const FIELD_SELECTOR = 'input, select, textarea, label, [contenteditable="true"]';

type State = {
    sessionId: string;
    queue: UiEventInput[];
    path: string;
    /** Видимое время на текущем экране. */
    visibleMs: number;
    visibleSince: number | null;
    clicksOnPage: number;
    recentClicks: Array<{ t: number; x: number; y: number }>;
    rageUntil: number;
    dirtyFields: Set<string>;
    lastRequestAt: number;
    errorsSent: number;
    errorKeys: Set<string>;
    originalFetch: typeof fetch;
    timer: ReturnType<typeof setInterval> | null;
};

let state: State | null = null;
/** Элементы, реакции на которые сейчас ждём: серия щелчков — один «мёртвый», а не пять. */
const watching = new WeakSet<Element>();

function now() {
    return Date.now();
}

function clip(text: string | null | undefined): string | null {
    if (!text) return null;
    const one = text.replace(/\s+/g, ' ').trim();
    if (!one) return null;
    return one.length > UI_EVENTS_TARGET_MAX ? `${one.slice(0, UI_EVENTS_TARGET_MAX - 1)}…` : one;
}

function getSessionId(): string {
    try {
        const saved = sessionStorage.getItem(SESSION_KEY);
        if (saved) return saved;
        const fresh = typeof crypto !== 'undefined' && 'randomUUID' in crypto
            ? crypto.randomUUID()
            : `${now()}-${Math.random().toString(36).slice(2)}`;
        sessionStorage.setItem(SESSION_KEY, fresh);
        return fresh;
    } catch {
        return `${now()}-${Math.random().toString(36).slice(2)}`;
    }
}

/**
 * Подпись над полем, не связанная с ним атрибутом for: в ОКК поля чаще всего
 * свёрстаны как `<div><label>Имя</label><input/></div>`. Берём ближайший
 * предыдущий элемент с коротким текстом — на уровне поля или его обёртки.
 */
function nearbyLabel(el: Element): string | null {
    for (let node: Element | null = el, depth = 0; node && depth < 2; node = node.parentElement, depth++) {
        const prev = node.previousElementSibling as HTMLElement | null;
        const text = prev?.textContent?.trim();
        if (text && text.length <= UI_EVENTS_TARGET_MAX && !prev!.querySelector('input, textarea, select')) return text;
    }
    return null;
}

/** Подпись поля: его <label>, aria-label, подпись рядом, placeholder или name. Значение — никогда. */
function fieldLabel(el: Element): string | null {
    const input = el as HTMLInputElement;
    const fromLabel = input.labels && input.labels.length > 0 ? input.labels[0].textContent : null;
    return clip(
        el.getAttribute('aria-label')
        || fromLabel
        || nearbyLabel(el)
        || el.getAttribute('placeholder')
        || el.getAttribute('title')
        || el.getAttribute('name')
        || el.id
        || el.tagName.toLowerCase(),
    );
}

/**
 * Подпись элемента. Берём исходный текст (textContent), а не видимый
 * (innerText): видимый приходит заглавными, если так оформлено стилем, и одна
 * кнопка в отчёте распалась бы на «Имя» и «ИМЯ».
 */
function elementLabel(el: Element): string | null {
    if (el.matches('input, select, textarea')) return fieldLabel(el);
    const text = el.textContent;
    return clip(el.getAttribute('aria-label') || el.getAttribute('title') || text || el.tagName.toLowerCase());
}

function push(event: UiEventType, fields: Partial<UiEventInput> = {}) {
    if (!state) return;
    state.queue.push({ t: now(), path: state.path, event, ...fields });
    if (state.queue.length > QUEUE_CAP) state.queue.splice(0, state.queue.length - QUEUE_CAP);
    if (state.queue.length >= FLUSH_AT_SIZE) void flush();
}

async function flush() {
    if (!state || state.queue.length === 0) return;
    const batch = state.queue.splice(0, UI_EVENTS_MAX_BATCH);
    try {
        const res = await state.originalFetch(UI_EVENTS_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: state.sessionId, events: batch }),
            keepalive: true,
        });
        // Сервер отказал (вход истёк, нет прав) — повтор не поможет, пачку не держим.
        if (!res.ok && res.status >= 500) state.queue.unshift(...batch);
    } catch {
        // Нет сети — вернём пачку в очередь, уйдёт со следующей.
        state.queue.unshift(...batch);
    }
}

/** Отправка при закрытии/скрытии вкладки: fetch может не успеть, sendBeacon успевает. */
function flushBeacon() {
    if (!state || state.queue.length === 0) return;
    while (state.queue.length > 0) {
        const batch = state.queue.splice(0, UI_EVENTS_MAX_BATCH);
        const body = new Blob([JSON.stringify({ sessionId: state.sessionId, events: batch })], { type: 'application/json' });
        const sent = typeof navigator.sendBeacon === 'function' && navigator.sendBeacon(UI_EVENTS_ENDPOINT, body);
        if (!sent) {
            state.queue.unshift(...batch);
            void flush();
            return;
        }
    }
}

/** Закрыть текущий экран: время на нём и брошенная форма. */
function leavePage() {
    if (!state) return;
    if (state.visibleSince !== null) {
        state.visibleMs += now() - state.visibleSince;
        state.visibleSince = document.hidden ? null : now();
    }
    if (state.dirtyFields.size > 0) {
        push('form_abandon', { target: Array.from(state.dirtyFields).join(', ').slice(0, 300), details: { fields: Array.from(state.dirtyFields) } });
        state.dirtyFields.clear();
    }
    push('page_view', { durationMs: Math.round(state.visibleMs), details: { clicks: state.clicksOnPage } });
}

function startPage(pathname: string) {
    if (!state) return;
    state.path = normalizeUiPath(pathname);
    state.visibleMs = 0;
    state.visibleSince = document.hidden ? null : now();
    state.clicksOnPage = 0;
}

/** Ждём реакции экрана на щелчок; не дождались — щелчок «мёртвый». */
function watchReaction(target: Element, label: string | null, interactive: boolean) {
    if (!state || watching.has(target)) return;
    watching.add(target);
    const startedAt = now();
    const hrefBefore = location.href;
    const focusBefore = document.activeElement;
    let changed = false;
    const observer = new MutationObserver(() => { changed = true; });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    setTimeout(() => {
        observer.disconnect();
        watching.delete(target);
        if (!state) return;
        const reacted = changed
            || location.href !== hrefBefore
            || document.activeElement !== focusBefore
            || state.lastRequestAt >= startedAt
            || !document.body.contains(target);
        if (reacted) return;
        push('dead_click', {
            target: label,
            details: {
                tag: target.tagName.toLowerCase(),
                interactive,
                pointer: getComputedStyle(target).cursor === 'pointer',
            },
        });
    }, DEAD_CLICK_WAIT_MS);
}

function onClick(e: MouseEvent) {
    if (!state || !(e.target instanceof Element)) return;
    const t = now();

    // «Злой» щелчок: серия в одно место — кнопка не отвечает или тормозит.
    state.recentClicks = state.recentClicks.filter((c) => t - c.t <= RAGE_WINDOW_MS);
    state.recentClicks.push({ t, x: e.clientX, y: e.clientY });
    const near = state.recentClicks.filter((c) => Math.hypot(c.x - e.clientX, c.y - e.clientY) <= RAGE_RADIUS_PX);

    const interactiveEl = e.target.closest(INTERACTIVE_SELECTOR);
    const el = interactiveEl || e.target;
    const label = elementLabel(el);

    if (near.length >= RAGE_CLICKS && t > state.rageUntil) {
        state.rageUntil = t + RAGE_WINDOW_MS;
        push('rage_click', { target: label, details: { tag: el.tagName.toLowerCase(), clicks: near.length } });
    }

    if (interactiveEl) {
        state.clicksOnPage += 1;
        push('click', { target: label, details: { tag: interactiveEl.tagName.toLowerCase() } });
    }

    // Мёртвым считаем щелчок по тому, что похоже на действие: кнопка/ссылка,
    // курсор «рука», или короткая надпись. Поля ввода и выделение текста — нет.
    if (el.closest(FIELD_SELECTOR)) return;
    if ((window.getSelection()?.toString() || '').length > 0) return;
    const looksClickable = Boolean(interactiveEl) || getComputedStyle(el).cursor === 'pointer';
    const shortText = label !== null && (el.textContent || '').trim().length <= UI_EVENTS_TARGET_MAX;
    if (looksClickable || shortText) watchReaction(el, label, Boolean(interactiveEl));
}

function onInput(e: Event) {
    if (!state || !(e.target instanceof Element)) return;
    const el = e.target;
    // Выпадающие списки, галочки и переключатели чаще всего отборы на экране,
    // а не форма: выбрал и ушёл — это нормально. Считаем только набранный текст.
    if (!el.matches('input, textarea, [contenteditable="true"]')) return;
    if (el.matches('[type="search"], [role="searchbox"], [type="checkbox"], [type="radio"], [type="range"]')) return;
    if (el.closest('[role="search"], [data-ui-events="ignore"]')) return;
    const label = fieldLabel(el);
    if (label) state.dirtyFields.add(label);
}

function onSubmit() {
    state?.dirtyFields.clear();
}

function onVisibility() {
    if (!state) return;
    if (document.hidden) {
        if (state.visibleSince !== null) {
            state.visibleMs += now() - state.visibleSince;
            state.visibleSince = null;
        }
        flushBeacon();
    } else {
        state.visibleSince = now();
    }
}

function onPageHide() {
    leavePage();
    flushBeacon();
}

function errorOnce(key: string, fields: Partial<UiEventInput>) {
    if (!state || state.errorsSent >= ERRORS_PER_SESSION || state.errorKeys.has(key)) return;
    state.errorKeys.add(key);
    state.errorsSent += 1;
    push(fields.event ?? 'error', fields);
}

function onError(e: ErrorEvent) {
    // Не загрузилась картинка — у такого события нет текста, это не ошибка экрана.
    if (!e.message) return;
    const message = clip(e.message);
    errorOnce(`error:${message}`, { event: 'error', target: message, details: { source: clip(e.filename), line: e.lineno } });
}

function onRejection(e: PromiseRejectionEvent) {
    const reason = e.reason instanceof Error ? e.reason.message : String(e.reason ?? '');
    const message = clip(reason);
    if (!message) return;
    errorOnce(`error:${message}`, { event: 'error', target: message, details: { kind: 'promise' } });
}

/** Обёртка fetch: ловит ошибки нашего API и отмечает сохранения. */
function patchFetch(original: typeof fetch): typeof fetch {
    return async function trackedFetch(input: RequestInfo | URL, init?: RequestInit) {
        let url = '';
        let method = (init?.method || 'GET').toUpperCase();
        try {
            if (typeof input === 'string') url = input;
            else if (input instanceof URL) url = input.href;
            else { url = input.url; method = (init?.method || input.method || 'GET').toUpperCase(); }
        } catch { /* не разобрали адрес — просто не пишем */ }

        let apiPath: string | null = null;
        try {
            const parsed = new URL(url, location.href);
            if (parsed.origin === location.origin && parsed.pathname.startsWith('/api/') && parsed.pathname !== UI_EVENTS_ENDPOINT) {
                apiPath = normalizeUiPath(parsed.pathname);
            }
        } catch { /* чужой адрес */ }

        if (apiPath && state) state.lastRequestAt = now();
        const response = await original(input as RequestInfo, init);
        if (apiPath && state) {
            if (!response.ok && response.status !== 401) {
                errorOnce(`api:${method}:${apiPath}:${response.status}`, {
                    event: 'api_error',
                    target: `${method} ${apiPath}`,
                    details: { status: response.status },
                });
            } else if (response.ok && method !== 'GET' && method !== 'HEAD') {
                // Что-то сохранилось — поля больше не «брошенные».
                state.dirtyFields.clear();
            }
        }
        return response;
    } as typeof fetch;
}

/** Запустить журнал на вкладке. Повторный вызов ничего не делает. */
export function startUiEventsTracker(pathname: string): () => void {
    if (typeof window === 'undefined' || state) return () => {};

    const originalFetch = window.fetch.bind(window);
    state = {
        sessionId: getSessionId(),
        queue: [],
        path: normalizeUiPath(pathname),
        visibleMs: 0,
        visibleSince: document.hidden ? null : now(),
        clicksOnPage: 0,
        recentClicks: [],
        rageUntil: 0,
        dirtyFields: new Set(),
        lastRequestAt: 0,
        errorsSent: 0,
        errorKeys: new Set(),
        originalFetch,
        timer: null,
    };
    window.fetch = patchFetch(originalFetch);

    document.addEventListener('click', onClick, true);
    document.addEventListener('input', onInput, true);
    document.addEventListener('submit', onSubmit, true);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    state.timer = setInterval(() => {
        if (!document.hidden) void flush();
    }, FLUSH_INTERVAL_MS);

    return () => {
        if (!state) return;
        onPageHide();
        if (state.timer) clearInterval(state.timer);
        window.fetch = state.originalFetch;
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('input', onInput, true);
        document.removeEventListener('submit', onSubmit, true);
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('error', onError);
        window.removeEventListener('unhandledrejection', onRejection);
        state = null;
    };
}

/** Переход на другой экран внутри приложения (без перезагрузки страницы). */
export function trackUiRoute(pathname: string) {
    if (!state) return;
    const next = normalizeUiPath(pathname);
    if (next === state.path) return;
    leavePage();
    startPage(pathname);
}
