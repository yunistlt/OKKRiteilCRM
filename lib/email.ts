import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { randomUUID } from 'crypto';
import { linkifyHtml } from '@/lib/html-links';
import { htmlToPlainText } from '@/lib/email/html-text';
import { brandAttachment, wrapInBrand } from '@/lib/email-brand';
import { appendToSentFolder } from './email/imap';
import { messageIdOf, withOpenMarks } from './email/open-marks';
import { withCatalog } from './templates/signature';

/**
 * Общая отправка писем через Yandex SMTP (как в app/api/widget/wishlist-email).
 * Деградирует мягко: если SMTP не настроен — возвращает { sent: false }, не бросает.
 */

export function isEmailConfigured(): boolean {
    return Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
}

/**
 * Соединение с почтовым сервером.
 *
 * Адрес берём из окружения, а не из кода: 12.10.2026 Яндекс перестал пускать
 * наш сервер к `smtp.yandex.ru` (таймаут с Vercel, при этом gmail и mail.ru с
 * той же машины отвечают за миллисекунды). Запасной путь — отправка через наш
 * российский VPS: там же стоит обратный прокси. Переключается переменными
 * `SMTP_HOST`/`SMTP_PORT`, перекладывать код для этого не придётся.
 *
 * `servername` пиним на настоящее имя почтового сервера: соединение идёт
 * сквозным TLS до Яндекса, даже когда адрес — наш VPS, и пароль по дороге
 * никто не видит.
 */
function createTransporter() {
    const host = process.env.SMTP_HOST || 'smtp.yandex.ru';
    const port = Number(process.env.SMTP_PORT || 465);
    const servername = process.env.SMTP_SERVERNAME || 'smtp.yandex.ru';

    return nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: {
            user: process.env.SMTP_USER, // rop@zmktlt.ru
            pass: process.env.SMTP_PASS, // пароль приложения Яндекс 360
        },
        tls: { servername },
        // Не ждём минуту на мёртвом соединении: человек стоит над письмом.
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
    });
}

export interface EmailAttachment {
    filename: string | null;
    content: Buffer;
    contentType?: string | null;
}

export interface SendEmailInput {
    to: string;
    subject: string;
    html: string;
    fromName?: string;
    replyTo?: string;                 // адрес для «Ответить» (напр. исходный отправитель)
    attachments?: EmailAttachment[];  // вложения для пересылки
}

export async function sendAppEmail({ to, subject, html, fromName = 'OKKRiteil CRM', replyTo, attachments }: SendEmailInput): Promise<{ sent: boolean; error?: string }> {
    if (!isEmailConfigured()) {
        console.warn('[email] SMTP не настроен (SMTP_USER/SMTP_PASS) — письмо не отправлено');
        return { sent: false, error: 'smtp_not_configured' };
    }

    try {
        const transporter = createTransporter();
        await transporter.sendMail({
            from: `"${fromName}" <${process.env.SMTP_USER}>`,
            to,
            subject,
            html: wrapInBrand(linkifyHtml(html)),
            replyTo,
            attachments: [brandAttachment(), ...(attachments || []).map((a) => ({
                filename: a.filename || 'attachment',
                content: a.content,
                contentType: a.contentType || undefined,
            }))],
        });
        return { sent: true };
    } catch (error: any) {
        console.error('[email] ошибка отправки:', error?.message || error);
        return { sent: false, error: error?.message || 'send_failed' };
    }
}

// ── Письма по заказу (переписка, привязанная к заказу RetailCRM) ──────────────

/** Текст письма из его HTML — для текстовой части MIME и для ленты переписки. */
export { htmlToPlainText };

/**
 * Служебный тег RetailCRM в теме письма: `[#N/NNNNN]`, где NNNNN — номер заказа,
 * а N — порядковый номер сообщения в переписке по заказу. По этому тегу почтовая
 * интеграция RetailCRM привязывает письмо к заказу (см. docs/email-secretary/OVERVIEW.md,
 * lib/email/classify.ts). Исходящие письма по заказу ОБЯЗАНЫ нести этот тег.
 */
// Разбор и сборка темы живут отдельно (`lib/email-subject.ts`): ими пользуется
// и браузер, а сюда тянется nodemailer.
import { buildOrderThreadSubject } from './email-subject';

export { buildOrderThreadSubject, stripOrderThreadTag, parseOrderNumberFromSubject } from './email-subject';

export interface SendOrderEmailInput {
    to: string;
    orderNumber: string | number;
    subjectText: string;          // человеческая часть темы (без тега) — тег добавится сам
    html: string;
    seq?: number;                 // порядковый номер сообщения в переписке (по умолчанию 1)
    fromName?: string;
    replyTo?: string;             // по умолчанию НЕ задаём: ответ должен вернуться в ящик rop@ для привязки в CRM
    attachments?: EmailAttachment[];
    /**
     * Копия и скрытая копия.
     *
     * Со стороны клиента в переписке обычно несколько человек — снабженец,
     * бухгалтер, начальник. Ответ только отправителю разваливает разговор на
     * два (ТЗ §4). Скрытая копия нужна реже, но нужна: руководителю показать
     * письмо, не втягивая его в переписку.
     */
    cc?: string[];
    bcc?: string[];
}

export interface SendOrderEmailResult {
    sent: boolean;
    appendedToSent: boolean;      // легла ли копия в «Отправленные» (нужно для видимости в CRM)
    /** Копия в «Отправленные» встала в очередь и уйдёт туда фоном, в ближайшую минуту. */
    appendQueued?: boolean;
    subject: string;
    messageId?: string;
    sentFolder?: string;
    error?: string;
    appendError?: string;
}

/**
 * Отправляет письмо по заказу так, чтобы оно было ВИДНО в почте и привязалось к заказу в RetailCRM:
 *  1) тема получает служебный тег `[#N/NNNNN]` (привязка к заказу);
 *  2) письмо собирается в MIME и отправляется по SMTP — с отметкой об открытии;
 *  3) копия без этой отметки (тот же Message-ID) дозаписывается в «Отправленные» по IMAP —
 *     иначе прямая SMTP-отправка не попадает ни в Sent, ни в RetailCRM.
 *
 * Важно: дозапись в Sent идёт по IMAP (порт 993). В РФ-окружении IMAP часто режется DPI —
 * функцию следует вызывать из боевого окружения (Vercel), где IMAP-интеграция почты уже работает.
 */
export async function sendOrderEmail(input: SendOrderEmailInput): Promise<SendOrderEmailResult> {
    const subject = buildOrderThreadSubject(input.orderNumber, input.subjectText, input.seq ?? 1);
    return sendTrackedEmail({ ...input, subject });
}

/**
 * То же письмо, что по заказу (SMTP + копия в «Отправленные»), но с готовой
 * темой — без тега заказа. Нужно письму из карточки клиента: оно про компанию,
 * а не про заказ (Андрей 11.12.2026).
 */
export async function sendTrackedEmail(
    input: Omit<SendOrderEmailInput, 'orderNumber' | 'subjectText' | 'seq'> & { subject: string },
): Promise<SendOrderEmailResult> {
    const subject = input.subject;

    if (!isEmailConfigured()) {
        return { sent: false, appendedToSent: false, subject, error: 'smtp_not_configured' };
    }

    const user = process.env.SMTP_USER as string;
    const fromName = input.fromName || 'ЗМК';
    const token = randomUUID();
    const messageId = messageIdOf(token);
    const date = new Date();
    const html = withCatalog(linkifyHtml(input.html));
    const branded = wrapInBrand(html);

    /**
     * Письмо клиенту и копия в «Отправленные» отличаются одним: в копии нет
     * отметки об открытии. Иначе менеджер открывал бы её в нашем ящике, а ОКК
     * считал, что письмо прочитал клиент.
     */
    const compose = (letter: string): Promise<Buffer> => {
        const composer = new MailComposer({
            from: `"${fromName}" <${user}>`,
            to: input.to,
            ...(input.cc?.length ? { cc: input.cc.join(', ') } : {}),
            ...(input.bcc?.length ? { bcc: input.bcc.join(', ') } : {}),
            subject,
            html: letter,
            // Текстовая часть обязательна: без неё письмо в папке «Отправленные»
            // лежит одним HTML, и лента переписки по заказу показывает пустоту.
            text: htmlToPlainText(html),
            replyTo: input.replyTo,
            messageId,
            date,
            attachments: [
                // Логотип письма вкладываем картинкой: ссылку почтовые клиенты
                // блокируют, и шапка оставалась бы пустой.
                brandAttachment(),
                ...(input.attachments || []).map((a) => ({
                    filename: a.filename || 'attachment',
                    content: a.content,
                    contentType: a.contentType || undefined,
                })),
            ],
        });
        return new Promise<Buffer>((resolve, reject) =>
            composer.compile().build((err, msg) => (err ? reject(err) : resolve(msg)))
        );
    };

    let raw: Buffer;
    let sentCopy: Buffer;
    try {
        [raw, sentCopy] = await Promise.all([compose(withOpenMarks(branded, token)), compose(branded)]);
    } catch (error: any) {
        return { sent: false, appendedToSent: false, subject, error: error?.message || 'compose_failed' };
    }

    // 1) Отправка по SMTP.
    try {
        const transporter = createTransporter();
        /**
         * Конверт перечисляем сами: раз письмо собрано заранее, SMTP не
         * вычитывает из него «Кому» и «Копию». Скрытая копия идёт только в
         * конверте — в заголовках письма её нет, на то она и скрытая.
         */
        const envelopeTo = Array.from(new Set([
            // В «Кому» может стоять несколько адресов через запятую.
            ...String(input.to ?? '').split(/[,;\s]+/),
            ...(input.cc ?? []),
            ...(input.bcc ?? []),
        ].map((address) => String(address ?? '').trim()).filter(Boolean)));

        await transporter.sendMail({ envelope: { from: user, to: envelopeTo }, raw });
    } catch (error: any) {
        console.error('[email] sendOrderEmail SMTP error:', error?.message || error);
        return { sent: false, appendedToSent: false, subject, messageId, error: error?.message || 'send_failed' };
    }

    /**
     * 2) Копия в «Отправленные» — ФОНОМ.
     *
     * Это отдельное соединение с ящиком: TLS, вход и заливка всего письма с
     * вложениями. Секунды, которые менеджер стоял и ждал уже отправленное
     * письмо («быстрее отправку писем можно сделать?» — Лена Парфёнова
     * 09.10.2026). Для клиента копия в Sent ничего не меняет: письмо у него
     * уже есть.
     *
     * Кладём письмо в очередь задач — её разбирает крон раз в минуту. Если
     * очередь недоступна, дозаписываем здесь же: лучше подождать, чем
     * потерять копию.
     */
    const queued = await queueSentAppend(sentCopy, messageId, subject);
    if (queued) {
        return { sent: true, appendedToSent: false, appendQueued: true, subject, messageId };
    }

    const appended = await appendToSentFolder(sentCopy, messageId);
    if (!appended.appended) {
        console.warn('[email] sendOrderEmail: письмо отправлено, но НЕ дозаписано в Sent:', appended.error);
    }

    return {
        sent: true,
        appendedToSent: appended.appended,
        subject,
        messageId,
        sentFolder: appended.folder,
        appendError: appended.appended ? undefined : appended.error,
    };
}

/** Где лежат письма, ждущие дозаписи в «Отправленные». */
export const SENT_QUEUE_BUCKET = 'okk-assets';
export const SENT_QUEUE_PREFIX = 'outgoing-mime';

/**
 * Положить готовое письмо в очередь на дозапись в «Отправленные».
 *
 * Само письмо кладём в хранилище, а в задачу — путь: MIME с вложениями весит
 * мегабайты, в поле задачи ему не место.
 *
 * Возвращает true, если задача встала в очередь.
 */
async function queueSentAppend(raw: Buffer, messageId: string, subject: string): Promise<boolean> {
    try {
        const { supabase } = await import('@/utils/supabase');
        const { safeEnqueueSystemJob } = await import('@/lib/system-jobs');

        const key = messageId.replace(/[<>]/g, '').replace(/[^a-zA-Z0-9._@-]/g, '-');
        const path = `${SENT_QUEUE_PREFIX}/${key}.eml`;

        const upload = await supabase.storage
            .from(SENT_QUEUE_BUCKET)
            .upload(path, new Uint8Array(raw), { contentType: 'message/rfc822', upsert: true });
        if (upload.error) {
            console.warn('[email] письмо не легло в хранилище для дозаписи:', upload.error.message);
            return false;
        }

        const job = await safeEnqueueSystemJob({
            jobType: 'email_sent_append',
            payload: { path, messageId, subject },
            priority: 40,
            // Одно письмо — одна дозапись, сколько бы раз задача ни повторилась.
            idempotencyKey: `email_sent_append:${key}`,
            // Сбой ящика бывает и семичасовым: лестница повторов терпит сутки.
            maxAttempts: 10,
        });

        if (!job) {
            await supabase.storage.from(SENT_QUEUE_BUCKET).remove([path]).catch(() => undefined);
            return false;
        }

        return true;
    } catch (e: any) {
        console.warn('[email] очередь дозаписи недоступна, пишем в Sent сразу:', e?.message ?? e);
        return false;
    }
}
