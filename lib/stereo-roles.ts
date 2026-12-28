/**
 * Какой канал стерео-записи Телфина — наш сотрудник. Чистые правила, без ИИ.
 *
 * Сверено на 30 записях 14.12.2026 (каждый канал расшифрован отдельно):
 *   • плечо записи «звонит внешний номер» (входящий, очередь) —
 *     сотрудник в канале 1, 15 из 15;
 *   • входящий, который взяла Василиса (121), — в канале 0 она и сотрудник, с которым она
 *     соединила, клиент в канале 1 (24.12.2026 сверено по звуку, 4 из 4);
 *   • исходящий, набранный из ОКК (Телфин звонит сначала сотруднику) — зависит от
 *     аппарата: обычно 1, а у Ярослава (143) 15.12.2026 все 6 звонков были в канале 0,
 *     и весь разговор записался наоборот. Поэтому сначала наши слова;
 *   • плечо «сотрудник → сотрудник» (клиента перевёл коллега) — сотрудник в канале 0, 4 из 4;
 *   • плечо «Василиса (108) → сотрудник» — наоборот: в канале 0 Василиса говорит
 *     «…Соединяю», и в нём же дальше звучит клиент; сотрудник в канале 1
 *     (24.12.2026 сверено по звуку, 4 из 4). До этого все такие разговоры писались наоборот;
 *   • прямой исходящий с телефона сотрудника — по-разному (обычно 1, у 108 и 118 — 0):
 *     решаем по нашим словам в канале («ЗМК», «завод металлических конструкций», «Василиса»).
 *   • слов нет — берём канал, в котором этот добавочный опознан по словам в прошлых
 *     звонках того же вида (`channelHabit`).
 * Раньше канал угадывал ИИ по тексту и путал, когда клиент сам отвечает как компания или
 * автоответчик («Вы позвонили в компанию…»).
 */

import { BOT_IN_EXTENSION, BOT_OUT_EXTENSION } from '@/lib/calls/bot-extensions';

export type Channel = 0 | 1;
/** Вид исходящего звонка: у одного аппарата канал в них может быть разным. */
export type OutgoingKind = 'okk' | 'phone';
export type ChannelPrior = {
    channel: Channel;
    /** true — канал однозначен, слова не проверяем. */
    sure: boolean;
    why: string;
    /** Исходящий: канал зависит от аппарата сотрудника. */
    outgoing?: OutgoingKind;
    /** Канал этого добавочного по прошлым звонкам, если уже известен. */
    habit?: Channel | null;
    /** Перевод от Василисы: чужой канал начинается с её объявления, потом в нём клиент. */
    fromBot?: boolean;
};


type Leg = {
    application?: string | null; from_username?: string | null; to_username?: string | null; storage_url?: string | null; record_uuid?: string | null };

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

/** Звонок заказан из ОКК: Телфин набирает сотрудника, потом клиента, и пишет номер клиента с обеих сторон. */
function isOkkCall(leg: Leg): boolean {
    if (leg.application === 'callback') return true;
    const digits = (v: string | null | undefined) => String(v ?? '').replace(/\D/g, '').slice(-10);
    return !isOurs(leg.from_username) && digits(leg.from_username).length === 10
        && digits(leg.from_username) === digits(leg.to_username);
}

/** Канал сотрудника по устройству звонка. null — карточки звонка нет, решаем по тексту. */
export function channelPrior(leg: Leg | null): ChannelPrior | null {
    if (!leg || !leg.from_username) return null;
    const fromOurs = isOurs(leg.from_username);
    const toOurs = isOurs(leg.to_username);
    if (fromOurs && toOurs && leg.from_username.split('*').pop() === BOT_OUT_EXTENSION) {
        return { channel: 1, sure: true, why: 'перевод от Василисы', fromBot: true };
    }
    if (fromOurs && toOurs) return { channel: 0, sure: true, why: 'перевод от коллеги' };
    if (!fromOurs && toOurs && leg.to_username!.split('*').pop() === BOT_IN_EXTENSION) {
        return { channel: 0, sure: true, why: 'входящий приняла Василиса' };
    }
    if (isOkkCall(leg)) return { channel: 1, sure: false, why: 'исходящий из ОКК', outgoing: 'okk' };
    if (!fromOurs) return { channel: 1, sure: true, why: 'звонит внешний номер' };
    return { channel: 1, sure: false, why: 'исходящий с телефона', outgoing: 'phone' };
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

/**
 * Канал добавочного по прошлым звонкам, где сотрудник опознан по словам.
 * Нужно хотя бы два звонка и согласие в четырёх из пяти — иначе молчим.
 */
export function channelHabit(past: Array<Channel | null | undefined>): Channel | null {
    const known = past.filter((c): c is Channel => c === 0 || c === 1);
    if (known.length < 2) return null;
    const ones = known.filter((c) => c === 1).length;
    if (ones / known.length >= 0.8) return 1;
    if (ones / known.length <= 0.2) return 0;
    return null;
}

type Word = { start: number; end: number; word: string };
type Segment = { start: number; end?: number; text: string; channel: number; words?: Word[] };

/** Пауза внутри реплики, после которой это уже следующая реплика. */
const PAUSE_SEC = 1;

/**
 * Разрезать куски распознавания по паузам.
 *
 * Каждый канал распознаётся отдельно, и ответы через паузу («Здравствуйте» на 8-й
 * секунде, «Соедините» на 20-й) приходят одним куском. Он вставал на место первого
 * слова, и выходило: сначала все ответы клиента, потом весь текст менеджера.
 * Время каждого слова известно — режем по нему. Нет слов — кусок остаётся целым.
 */
export function splitByPauses<T extends Segment>(segments: T[]): Segment[] {
    return segments.flatMap((segment): Segment[] => {
        const words = (segment.words ?? []).filter((w) =>
            w && typeof w.word === 'string' && Number.isFinite(w.start) && Number.isFinite(w.end));
        if (words.length < 2) return [segment];
        const parts: Word[][] = [[words[0]]];
        for (let i = 1; i < words.length; i++) {
            if (words[i].start - words[i - 1].end >= PAUSE_SEC) parts.push([]);
            parts[parts.length - 1].push(words[i]);
        }
        return parts.map((part) => ({
            channel: segment.channel,
            start: part[0].start,
            end: part[part.length - 1].end,
            text: part.map((w) => w.word).join('').trim(),
        }));
    });
}

const CONNECTING = /соединя(?:ю|ем)(?![а-яё])[.!…]*/i;
// Объявление оборвалось до «Соединяю» — узнаём его по началу.
const ANNOUNCEMENT = /пропущенного звонка|приняла василис|клиент\S* (?:который|хочет|попросил|запросил|интересуется)|срок\S* (?:и |по )?отгрузк/i;

/** Объявление Василисы в тексте: где оно кончается. 0 — объявления нет. */
export function announcementEnd(text: string): number {
    const m = CONNECTING.exec(text);
    return m ? m.index + m[0].length : 0;
}

export function isAnnouncement(text: string): boolean {
    return ANNOUNCEMENT.test(text) || CONNECTING.test(text);
}

/**
 * Отделить объявление Василисы («Звонок приняла Василиса… Соединяю.») от слов клиента:
 * после перевода клиент звучит в том же канале. Куски — одного канала, по порядку времени.
 */
export function splitAnnouncement<T extends Segment>(segments: T[]): { announcement: Segment[]; rest: Segment[] } {
    const at = segments.findIndex((s) => announcementEnd(s.text) > 0);
    if (at < 0) {
        const cut = segments.length && isAnnouncement(segments[0].text) ? 1 : 0;
        return { announcement: segments.slice(0, cut), rest: segments.slice(cut) };
    }
    const last = segments[at];
    const end = announcementEnd(last.text);
    const announcement: Segment[] = segments.slice(0, at);
    const rest: Segment[] = segments.slice(at + 1);
    const tail = last.text.slice(end).trim();
    if (!tail) return { announcement: [...announcement, last], rest };
    const words = last.words ?? [];
    const w = words.findIndex((x) => CONNECTING.test(x?.word ?? ''));
    const byWords = w >= 0 && w < words.length - 1;
    announcement.push({ ...last, text: last.text.slice(0, end).trim(), words: byWords ? words.slice(0, w + 1) : undefined });
    rest.unshift({ ...last, text: tail, start: byWords ? words[w + 1].start : last.start, words: byWords ? words.slice(w + 1) : undefined });
    return { announcement, rest };
}
