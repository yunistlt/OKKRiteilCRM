/**
 * Письмо Василисы после звонка своему клиенту — чистые правила (владелец 15.12.2026):
 *   • клиент просит «напишите на почту» или согласен на каталог — пишет сама Василиса;
 *   • перед отправкой письмо проверяет и правит GPT;
 *   • есть потребность — это разговор менеджера, письма нет.
 * Отправка — `vasilisa-letter.ts`.
 */
import { phoneKey } from '@/lib/sales-rop/missed-calls-rules';
import type { BotFacts, BotOutcome } from '@/lib/sales-rop/voicebot-rules';

export type LetterKind = 'write' | 'catalog';
/** Сколько письмо ждёт проверки или почты, прежде чем мы просим написать менеджера. */
export const LETTER_WAIT_HOURS = 24;

/** Нужно ли письмо. Потребность и соединение — менеджеру, «не звоните» — никому. */
export function letterKind(outcome: BotOutcome, facts: BotFacts): LetterKind | null {
    if (facts.stop || facts.kind === 'client' || facts.kind === 'wrong' || outcome === 'transferred') return null;
    return facts.letter === 'write' || facts.letter === 'catalog' ? facts.letter : null;
}

export function validEmail(v: unknown): string | null {
    const s = String(v ?? '').trim().toLowerCase();
    return /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(s) ? s : null;
}

/**
 * Куда писать. Заказы — от свежих к старым.
 *   1. адрес, который клиент продиктовал;
 *   2. почта из заказа с номером, на который звонили: это тот же человек;
 *   3. карточка клиента; 4. самый свежий заказ с почтой.
 * Карточка — после заказа: 30.12.2026 у «Офис ПРО» в ней стоял мёртвый чужой адрес, письмо вернулось.
 */
export function letterAddress(p: {
    dictated?: string | null;
    card?: string | null;
    orders: Array<{ phone?: string | null; email?: string | null }>;
    calledPhone?: string | null;
}): string | null {
    const key = phoneKey(p.calledPhone);
    const withEmail = p.orders.filter((o) => validEmail(o.email));
    const same = key ? withEmail.find((o) => phoneKey(o.phone) === key) : undefined;
    return validEmail(p.dictated) ?? validEmail(same?.email) ?? validEmail(p.card) ?? validEmail(withEmail[0]?.email);
}

/** Адреса из письма почтового сервера «не доставлено». Задержка доставки — ещё не отказ. */
export function bouncedAddresses(fromEmail: unknown, body: unknown): string[] {
    if (!/^(mailer-daemon|postmaster)@/i.test(String(fromEmail ?? '').trim())) return [];
    const found = String(body ?? '')
        .split(/(?=^Final-Recipient:)/im)
        .filter((part) => /^Final-Recipient:/i.test(part) && /^Action:\s*failed/im.test(part))
        .map((part) => validEmail(part.match(/^Final-Recipient:\s*rfc822;\s*<?([^\s>]+)/i)?.[1]))
        .filter((x): x is string => Boolean(x));
    return Array.from(new Set(found));
}

export type LetterDraft = { subject: string; text: string };

/** Заготовка. Слова — те же, что Василиса говорит по телефону; придумывать в ней нечего. */
export function letterDraft(p: { kind: LetterKind; name?: string | null; bought?: string | null; sameDay: boolean }): LetterDraft {
    const when = p.sameDay ? 'Сегодня' : 'Недавно';
    const intro = p.kind === 'write'
        ? `Это Василиса, компания ЗМК. ${when} звонила вам, вы попросили написать на почту.`
        : `Это Василиса, компания ЗМК. ${when} говорили с вами по телефону. Как договорились, отправляю каталог: он открывается по кнопке под письмом.`;
    const ask = [p.bought?.trim(), 'Подскажите, планируете что-то приобретать из металла в этом году или в следующем?'].filter(Boolean).join(' ');
    const news = 'Мы запустили цех мебели на металлокаркасе для офиса и ряд новых категорий: шкафы для ЛВЖ и прочее.'
        + (p.kind === 'write' ? ' Каталог открывается по кнопке под письмом.' : '');
    return {
        subject: p.kind === 'write' ? 'Компания ЗМК, по нашему звонку' : 'Каталог ЗМК, как договорились',
        text: [
            p.name?.trim() ? `Добрый день, ${p.name.trim()}!` : 'Добрый день!',
            intro,
            p.kind === 'write' ? ask : null,
            news,
            'Если что-то нужно, просто ответьте на это письмо, и с вами свяжется менеджер.',
        ].filter(Boolean).join('\n\n'),
    };
}

/**
 * Последняя проверка без модели: правка не добавила чисел, ссылок и адресов, которых
 * не было в заготовке. Возвращает, что не так; null — можно отправлять.
 */
export function letterProblem(before: LetterDraft, after: LetterDraft): string | null {
    const all = `${before.subject}\n${before.text}`;
    const now = `${after.subject}\n${after.text}`;
    const known = new Set(all.match(/\d+/g) ?? []);
    if ((now.match(/\d+/g) ?? []).some((n) => !known.has(n))) return 'в письме появилось число, которого не было';
    if (/https?:|www\.|@|[a-z0-9-]+\.(ru|com|рф)/i.test(now)) return 'в письме появилась ссылка или адрес';
    if (/[{}<>[\]]/.test(now)) return 'в письме остались служебные знаки';
    if (!after.subject.trim() || after.subject.length > 120 || /\n/.test(after.subject)) return 'тема пустая или слишком длинная';
    if (after.text.trim().length < 80 || after.text.length > 2000) return 'текст слишком короткий или длинный';
    return null;
}

export function letterHtml(text: string): string {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return text.trim().split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
}
