/**
 * Василиса звонит своим клиентам — чистые правила и тексты (владелец 15.12.2026):
 *   • отдельный от Ярослава список: юрлица, которых Анна ему не отдала;
 *   • 25 клиентов в день, каждому — один звонок;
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
