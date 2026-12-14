/**
 * Какой канал стерео-записи Телфина — наш сотрудник. Чистые правила, без ИИ.
 *
 * Сверено на 30 записях 14.12.2026 (каждый канал расшифрован отдельно):
 *   • плечо записи «звонит внешний номер» (входящий, очередь, перезвон из ОКК) —
 *     сотрудник в канале 1, 15 из 15;
 *   • плечо «сотрудник → сотрудник» (клиента перевёл коллега) — сотрудник в канале 0, 4 из 4;
 *   • прямой исходящий с телефона сотрудника — по-разному (обычно 1, у 108 и 118 — 0):
 *     решаем по нашим словам в канале («ЗМК», «завод металлических конструкций», «Василиса»).
 * Раньше канал угадывал ИИ по тексту и путал, когда клиент сам отвечает как компания или
 * автоответчик («Вы позвонили в компанию…»).
 */

export type Channel = 0 | 1;
export type ChannelPrior = { channel: Channel; sure: boolean; why: string };

type Leg = { from_username?: string | null; to_username?: string | null; storage_url?: string | null; record_uuid?: string | null };

/** Наш добавочный в Телфине пишется как «12037*119». */
const isOurs = (v: string | null | undefined) => typeof v === 'string' && v.includes('*');

/** Плечо звонка, которое записано в файл: по ссылке на запись, иначе по номеру записи. */
export function recordedLeg(payload: any, recordingUrl?: string | null, recordUuids?: string[] | null): Leg | null {
    const cdr: Leg[] = Array.isArray(payload?.cdr) ? payload.cdr : [];
    const withRecord = cdr.filter((c) => c && (c.storage_url || c.record_uuid));
    if (recordingUrl) {
        const byUrl = withRecord.find((c) => c.storage_url === recordingUrl);
        if (byUrl) return byUrl;
    }
    if (recordUuids?.length) {
        const byUuid = withRecord.find((c) => c.record_uuid && recordUuids.includes(c.record_uuid));
        if (byUuid) return byUuid;
    }
    return withRecord.length === 1 ? withRecord[0] : null;
}

/** Канал сотрудника по устройству звонка. null — карточки звонка нет, решаем по тексту. */
export function channelPrior(leg: Leg | null): ChannelPrior | null {
    if (!leg || !leg.from_username) return null;
    const fromOurs = isOurs(leg.from_username);
    const toOurs = isOurs(leg.to_username);
    if (fromOurs && toOurs) return { channel: 0, sure: true, why: 'перевод от коллеги' };
    if (!fromOurs) return { channel: 1, sure: true, why: 'звонит внешний номер' };
    return { channel: 1, sure: false, why: 'исходящий с телефона' };
}

// Как распознаватель пишет «ЗМК»: ЗМК, ЗМГ, ЖМК, ЗНК, «Земка», «Зенка». Без \b — с кириллицей он не работает.
const OUR_WORDS = /(?:^|[^а-яё])(?:[зж]\s?[мн]\s?[кг]|зм\s?к|з[еэ][мн]к|завод\s+металл|металлоконструкц|василис)/i;

export function hasOurWords(text: string): boolean {
    return OUR_WORDS.test(text || '');
}

/**
 * Канал сотрудника по тексту каналов, если по устройству не ясно.
 * Наши слова только в одном канале — он. Иначе null (решать дальше).
 */
export function channelByWords(text0: string, text1: string): Channel | null {
    const a = hasOurWords(text0);
    const b = hasOurWords(text1);
    if (a && !b) return 0;
    if (b && !a) return 1;
    return null;
}
