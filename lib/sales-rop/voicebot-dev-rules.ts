/**
 * Василиса звонит своим клиентам — чистые правила и тексты (владелец 15.12.2026):
 *   • отдельный от Ярослава список: юрлица, которых Анна ему не отдала;
 *   • 25 разговоров в день (Андрей 22.12.2026: «25 разговоров, а не 25 звонков»), каждому клиенту — один звонок;
 *   • что-то нужно — соединяет с менеджером, первым — с менеджером клиента.
 * Связь с базой — `voicebot-dev.ts`.
 */
import { clientWorkHour, dialNumber, type BotFacts, type BotOutcome } from '@/lib/sales-rop/voicebot-rules';

/** Василиса взяла своего клиента в звонок. Номер этого события и есть номер задачи для сервера бота. */
export const EV_DEV_CALL = 'dev_bot_call';
export const EV_DEV_RESULT = 'dev_bot_result';

export type DevCallCandidate = {
    clientKey: string;
    rank: number;
    phone: string | null;
    /** Смещение клиента от Москвы в часах; null — не известно. */
    shift: number | null;
};

/** Список на день — с запасом: из звонков до разговора доходит примерно каждый третий-четвёртый. */
export const DEV_POOL = 4;

/**
 * Состоялся ли разговор: клиент ответил живым голосом. Не дозвонились, автоответчик, сбой — не разговор,
 * в дневную норму не идут (Андрей 22.12.2026).
 */
export function devTalked(outcome: string, dialog: { who?: string; text?: string | null }[] | null | undefined): boolean {
    if (['no_answer', 'failed', 'too_long', 'busy'].includes(outcome)) return false;
    return (dialog ?? []).some((d) => d.who === 'client' && String(d.text ?? '').trim().length > 0);
}

/**
 * Номер не сработал: не дозвонились, автоответчик, никто не заговорил или «не туда попали».
 * Тогда клиенту звоним по следующему номеру из карточки (Андрей 22.12.2026).
 */
export function devPhoneFailed(outcome: string, dialog: { who?: string; text?: string | null }[] | null | undefined, facts?: BotFacts | null): boolean {
    return facts?.kind === 'wrong' || !devTalked(outcome, dialog);
}

const tenDigits = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-10);

/** Следующий номер клиента: по порядку, без уже набранных неудачно и отмеченных «не тот номер». */
export function nextDevPhone(phones: unknown[], tried: string[], wrong: string[]): string | null {
    const skip = new Set([...tried, ...wrong].map(tenDigits));
    const seen = new Set<string>();
    for (const p of phones) {
        const key = tenDigits(p);
        if (key.length !== 10 || seen.has(key)) continue;
        seen.add(key);
        if (!skip.has(key) && dialNumber(String(p))) return String(p);
    }
    return null;
}

/** Первый по списку, у кого сейчас рабочее время и есть номер для набора. */
export function pickDevCall<T extends DevCallCandidate>(list: T[], now: Date, hours: { from: number; to: number }, spam: Set<string>): T | null {
    return [...list]
        .sort((a, b) => a.rank - b.rank)
        .find((c) => {
            const dial = dialNumber(c.phone ?? '');
            return dial !== null && !spam.has(dial.slice(-10)) && clientWorkHour(c.shift, now, hours);
        }) ?? null;
}

/** Есть ли потребность: клиент сам сказал, что ему нужно, или его соединили с менеджером. */
export function devHasDemand(outcome: BotOutcome, facts: BotFacts): boolean {
    if (facts.stop) return false;
    return outcome === 'transferred' || facts.kind === 'client';
}

/**
 * Сырьё для шпаргалки к звонку (Андрей 22.12.2026: «пусть ОКК собирает сам»). Склоняет и складывает фразы сервер бота
 * (`ops/voicebot/development/card_okk.py`): кого позвать, что брал, по чему работали.
 */
export type DevCardData = {
    company: string;
    first: string | null;
    patronymic: string | null;
    /** Позиции последнего заказа, самые дорогие первыми: первая и есть «что брал». */
    items: string[];
    year: number | null;
    email: boolean;
    sphere: string | null;
};

export function devCardData(
    candidate: { client_name?: unknown; last_purchase_on?: unknown; sphere_name?: unknown },
    order: { first?: unknown; patronymic?: unknown; email?: unknown; items?: unknown } | null | undefined,
): DevCardData | null {
    const company = String(candidate.client_name ?? '').replace(/\s+/g, ' ').trim();
    if (!company) return null;
    const text = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : null);
    const items = (Array.isArray(order?.items) ? order!.items : [])
        .map((i: any) => ({ name: text(i?.offer?.name) ?? text(i?.productName), sum: Number(i?.initialPrice ?? 0) * Number(i?.quantity ?? 1) }))
        .filter((i): i is { name: string; sum: number } => Boolean(i.name))
        .sort((a, b) => (b.sum || 0) - (a.sum || 0))
        .map((i) => i.name);
    const year = Number(String(candidate.last_purchase_on ?? '').slice(0, 4));
    return {
        company,
        first: text(order?.first),
        patronymic: text(order?.patronymic),
        items: items.slice(0, 5),
        year: year > 2000 ? year : null,
        email: Boolean(text(order?.email)),
        sphere: text(candidate.sphere_name),
    };
}

/** Дополнение к инструкции: кто это, что брал и куда соединять. */
export function devRoutingText(c: { name: string | null; categories: string[]; staff?: string }): string {
    const own = c.categories.filter((x) => x && x !== 'Прочее' && x !== 'Доставка');
    const about = [
        c.name ? `Звонишь в компанию «${c.name.replace(/\s+/g, ' ').trim()}».` : null,
        own.length ? `Раньше брали: ${own.join(', ')}.` : null,
    ].filter(Boolean).join(' ');
    return [
        about,
        'Куда соединять.',
        '- Нужна продукция, хотят купить или посчитать — с менеджером: transfer=true, to="sales".',
        '- Рекламация, брак, жалоба на полученный товар → «Сейчас соединю со специалистом по рекламациям, минутку.», end=true, transfer=true, to="complaint".',
        '- Сроки, отгрузка, доставка по заказу → «Сейчас соединю с логистом, минутку.», end=true, transfer=true, to="shipping".',
        c.staff,
        'Отвечай строго JSON: {"say": "что сказать вслух", "end": false, "transfer": false, "to": ""}',
    ].filter(Boolean).join('\n');
}

/** Разбор разговора после звонка: здесь звонил завод, а не клиент. */
export const DEV_FACTS_PROMPT = `Ниже разговор голосового помощника завода с клиентом, который раньше покупал: помощник позвонил сам и спросил, нужно ли что-нибудь изготовить.
Выпиши, что сообщил клиент. Ничего не додумывай: чего не было — пустая строка.
kind: "client" — сказал, что ему сейчас нужна продукция завода или расчёт;
"wrong" — сам сказал, что это не та компания или не тот номер;
"unknown" — всё остальное: сейчас не нужно, просит позже, занимается другой человек, автоответчик, понять не удалось.
stop — только если прямо просит больше не звонить: его слова; иначе пустая строка.
Ответ строго JSON:
{"kind": "unknown", "product": "что нужно", "details": "подробности, если сказал",
 "callback": "когда перезвонить, если сказал", "name": "", "company": "", "stop": "",
 "summary": "суть для менеджера одной фразой"}`;

export const DEV_SILENT = 'Совсем не слышно вас. Всего доброго!';
export const DEV_LEAD = 'Клиент, который раньше у нас покупал';
