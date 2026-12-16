/**
 * Урок «Разговор» и оценка разговоров менеджера развития — чистые правила, без базы и сети.
 * ТЗ: docs/sales-rop/CLIENT_DEV_TALK_TRAINER_TZ.md. Тексты критериев, сценариев и роли клиента — в настройках ИИ-РОП.
 */
import { channelByWords, channelHabit } from '@/lib/stereo-roles';

/** Журнал «Моего дня» (`sales_rop_now_event`): своих таблиц у тренажёра нет. */
export const EV_TRAIN = 'talk_train';
export const EV_SCORE = 'talk_score';

export type Scenario = { title: string; role: string };

export type TrainClient = {
    taskId: number;
    cardId: number | null;
    company: string;
    contact: string | null;
    position: string | null;
    sphere: string | null;
    bought: string[];
    /** «Такие клиенты берут ещё» — менеджеру до звонка не показываем. */
    suggest: string[];
    /** «4 покупки на …, последняя … дн назад» из задачи. */
    history: string | null;
};

export type Verdict = {
    n: number;
    criterion: string;
    /** na — в этом разговоре возникнуть не мог, считается выполненным. */
    status: 'ok' | 'fail' | 'na';
    why: string;
    said: string | null;
    better: string | null;
};

export type TalkScore = { total: number; done: number; items: Verdict[] };

export type Replica = { who: 'manager' | 'client'; text: string; t?: number };

const lines = (raw: unknown) => String(raw ?? '').split('\n').map((x) => x.trim()).filter(Boolean);

export const parseCriteria = (raw: unknown): string[] => lines(raw).map((x) => x.replace(/^\d+[.)]\s*/, ''));

/** Строка настройки: «Название | роль клиента». */
export const parseScenarios = (raw: unknown): Scenario[] =>
    lines(raw)
        .map((x) => {
            const [title, ...role] = x.split('|');
            return { title: title.trim().replace(/^\d+[.)]\s*/, ''), role: role.join('|').trim() };
        })
        .filter((s) => s.title && s.role);

/** Проходной балл не больше числа критериев; пусто или ноль — все. */
export const passMark = (raw: unknown, total: number): number => {
    const n = Math.round(Number(raw));
    return Number.isFinite(n) && n > 0 ? Math.min(n, total) : total;
};

const listAfter = (text: string, re: RegExp) =>
    (text.match(re)?.[1] ?? '').split(',').map((x) => x.trim()).filter(Boolean);

/** Что брал и что предложить — из текста задачи (`clientDevReason`). */
export function parseTaskReason(text: string | null | undefined) {
    const t = String(text ?? '');
    return {
        bought: listAfter(t, /Берёт: ([^.]+)\./),
        suggest: listAfter(t, /берут ещё ([^.]+)\./),
        sphere: t.match(/такие клиенты в сфере «([^»]+)»/)?.[1] ?? null,
        history: t.match(/(\d[\d\s ]* покуп\S* на [^.]+назад)\./)?.[1] ?? null,
    };
}

/** Сценарии по очереди, прошли все — случайно, но не тот же, что в прошлый раз. */
export function pickScenario(count: number, attempts: number, last: number | null, rnd: () => number = Math.random): number {
    if (count <= 1) return 0;
    if (attempts < count) return attempts;
    const pool = Array.from({ length: count }, (_, i) => i).filter((i) => i !== last);
    return pool[Math.floor(rnd() * pool.length)];
}

/** Новый клиент каждую попытку; все уже были — тот, кто был раньше всех. `used` — от старых к новым. */
export function pickClient<T extends { key: string }>(clients: T[], used: string[]): T | null {
    if (!clients.length) return null;
    const at = (c: T) => used.lastIndexOf(c.key);
    return clients.reduce((best, c) => (at(c) < at(best) ? c : best));
}

/** Роль клиента для голосового движка. Подстановки в фигурных скобках — из карточки. */
export function buildClientPrompt(base: string, scenario: Scenario, client: TrainClient, need: string): string {
    const values: Record<string, string> = {
        сценарий: scenario.role,
        компания: client.company,
        контакт: client.contact ?? 'Сергей Викторович',
        сфера: client.sphere ?? 'не указана',
        брал: client.bought.join(', ') || 'оборудование завода ЗМК',
        история: client.history ?? 'давно',
        потребность: need,
        подходит: client.suggest.join(', '),
    };
    const fill = (s: string) => s.replace(/\{([а-яё]+)\}/gi, (all, k) => values[k] ?? all);
    // Сначала сценарий: в его тексте свои подстановки.
    return fill(fill(base));
}

const norm = (s: string) => s.toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();

/** Цитата настоящая: слова идут в разговоре подряд. Придуманную не показываем. */
export const isQuote = (quote: string, text: string) => {
    const q = norm(quote);
    return q.length >= 3 && ` ${norm(text)} `.includes(` ${q} `);
};

/**
 * Ответ модели → оценка. Число критериев и итог считает код. Критерий, о
 * котором модель промолчала, — не выполнен; «не мог возникнуть» без причины — тоже.
 */
export function readVerdicts(raw: any, criteria: string[], text: string): TalkScore {
    const byN = new Map<number, any>((Array.isArray(raw?.items) ? raw.items : []).map((x: any) => [Number(x?.n), x]));
    const items = criteria.map((criterion, i): Verdict => {
        const x = byN.get(i + 1) ?? {};
        const why = String(x.why ?? '').trim();
        const status = x.status === 'ok' || (x.status === 'na' && why) ? x.status : 'fail';
        const said = String(x.said ?? '').replace(/^\s*Менеджер:\s*/, '').replace(/^[«"]|[»"]$/g, '').trim();
        const better = String(x.better ?? '').replace(/^[«"]|[»"]$/g, '').trim();
        return {
            n: i + 1,
            criterion,
            status,
            why: why || (status === 'fail' ? 'В разговоре этого не было.' : ''),
            said: said && isQuote(said, text) ? said : null,
            better: status === 'fail' && better ? better : null,
        };
    });
    return { total: criteria.length, done: items.filter((v) => v.status !== 'fail').length, items };
}

const SIDES = ['Менеджер', 'Клиент'] as const;

/** Подписи сторон перепутаны? Решаем по нашим словам («ЗМК»); их нет или они у обоих — null. */
export function sidesSwapped(text: string): boolean | null {
    const own = { Менеджер: '', Клиент: '' };
    let who: (typeof SIDES)[number] | null = null;
    for (const line of text.split('\n')) {
        who = SIDES.find((s) => line.startsWith(`${s}:`)) ?? who;
        if (who) own[who] += ` ${line.replace(/^(Менеджер|Клиент):/, '')}`;
    }
    const channel = channelByWords(own.Менеджер, own.Клиент);
    return channel === null ? null : channel === 1;
}

/**
 * Расшифровки с верными подписями. Канал сотрудника зависит от аппарата, поэтому
 * звонок без наших слов читаем так же, как остальные звонки этого менеджера.
 */
export function fixSides(texts: string[]): string[] {
    const known = texts.map(sidesSwapped);
    const habit = channelHabit(known.map((x) => (x === null ? null : x ? 1 : 0))) === 1;
    return texts.map((t, i) => (known[i] ?? habit
        ? t.replace(/^(Менеджер|Клиент):/gm, (_, s) => (s === 'Менеджер' ? 'Клиент:' : 'Менеджер:'))
        : t));
}

/** Разбор своего звонка: одна-две реплики, с настоящей цитатой — первыми. */
export const mainErrors = (items: Verdict[], limit = 2): Verdict[] =>
    items
        .filter((v) => v.status === 'fail' && v.better)
        .sort((a, b) => Number(Boolean(b.said)) - Number(Boolean(a.said)) || a.n - b.n)
        .slice(0, limit);

/** Главные ошибки дня: что повторялось чаще; по каждой — один пример. */
export function dayErrors(scores: Array<{ items: Verdict[]; client: string }>, limit = 3) {
    const by = new Map<number, { times: number; best: Verdict; client: string }>();
    for (const s of scores) {
        for (const v of s.items) {
            if (v.status !== 'fail' || !v.better) continue;
            const cur = by.get(v.n);
            if (!cur) by.set(v.n, { times: 1, best: v, client: s.client });
            else {
                cur.times += 1;
                if (!cur.best.said && v.said) { cur.best = v; cur.client = s.client; }
            }
        }
    }
    return Array.from(by.values())
        .sort((a, b) => b.times - a.times || Number(Boolean(b.best.said)) - Number(Boolean(a.best.said)) || a.best.n - b.best.n)
        .slice(0, limit);
}

/** Средняя оценка с одним знаком; разговоров нет — null, а не ноль. */
export const average = (xs: number[]): number | null =>
    xs.length ? Math.round((xs.reduce((s, x) => s + x, 0) / xs.length) * 10) / 10 : null;

const CLOSED = /потребност|есть\s+ли|нужн[оаы]?\s+ли|нет\s+ли|не\s+нужн|не\s+требу|интересу[её]т\s+ли|планируете\s+ли/i;
const OPEN = /(^|[^а-яё])(что|чего|чем|как|какие|какое|какой|какую|каких|над чем|где|когда|кто|куда|расскажите)([^а-яё]|$)/i;
// Без окончания: «печи» и «печь», «шкафы» и «шкафов».
const stem = (w: string) => norm(w).split(' ').map((x) => x.slice(0, Math.min(6, Math.max(3, x.length - (x.length > 5 ? 2 : 1)))));

const namesCategory = (text: string, category: string) => {
    const words = norm(text).split(' ');
    return stem(category).every((s) => words.some((w) => w.startsWith(s)));
};

/** Подготовка перед набором: проверяет код, модель не нужна. Пустой список — готов звонить. */
export function checkPrep(input: { who: string; categories: string; question: string }, client: Pick<TrainClient, 'bought' | 'suggest'>): string[] {
    const out: string[] = [];
    if (norm(input.who).length < 3) out.push('Напишите, кому звоните: имя или должность.');
    const named = client.suggest.filter((c) => namesCategory(input.categories, c));
    if (named.length < 2) {
        out.push(`Нужны две категории из задачи, которые клиент ещё не брал: ${client.suggest.join(', ')}.`);
    }
    const q = input.question.trim();
    if (CLOSED.test(q)) out.push('На такой вопрос ответят «нет». Спросите о работе клиента: «Что сейчас у вас в работе? Что ещё вам изготовить?»');
    else if (q.length < 8 || !OPEN.test(q)) out.push('Первый вопрос — открытый: начните с «что», «как», «какие», «над чем».');
    return out;
}

export type GateInput = { enabled: boolean; voiceReady: boolean; isClientDev: boolean; passed: boolean };

/**
 * Закрыт ли план дня. Пока голосовой звонок не подключён, пройти тренировку
 * нельзя — и запирать работу нельзя: допуск начинает действовать с подключением.
 */
export const gateClosed = (g: GateInput) => g.isClientDev && g.enabled && g.voiceReady && !g.passed;
