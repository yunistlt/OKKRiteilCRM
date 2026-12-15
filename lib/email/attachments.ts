/**
 * Вложения писем остаются у нас.
 *
 * Андрей 14.10.2026: «надо значит хранить и вложения». До сих пор мы держали
 * только опись — имя, тип, размер, — а сам файл жил в ящике rop@zmktlt.ru.
 * Пока письмо в ящике, это работало; почистили ящик — вложение потеряно, и в
 * поиске по файлам его нет.
 *
 * Сохраняем отдельным проходом, а не в приёме почты: приём разбирает заявки и
 * заводит заказы, и ронять его из-за тяжёлого вложения нельзя. Проход идёт по
 * письмам, у которых вложения есть, а файлов мы ещё не забрали.
 *
 * Дубли закрыты с двух сторон (Андрей: «тоже важно, чтобы не плодить дубли»):
 * путь в хранилище считается от письма и имени файла, поэтому повтор
 * переписывает тот же объект, а не плодит новый; строка в заказе ставится
 * только если такой же там ещё не лежит.
 */
import { createHash } from 'crypto';
import { supabase } from '@/utils/supabase';
import { fetchEmailContentByUid, openImapSession } from '@/lib/email/imap';
import { safeStorageSegment } from '@/lib/storage-path';
import { findOrderByOurReply } from '@/lib/order-mail/link';

const BUCKET = 'okk-assets';

/** Больше 25 МБ в заказ не кладём — тот же порог, что у ручной загрузки. */
const MAX_BYTES = 25 * 1024 * 1024;

export type StoredAttachment = {
    filename: string;
    contentType: string | null;
    size: number | null;
    /** Путь в хранилище. Пока его нет, файл есть только в ящике. */
    storagePath?: string;
};

/**
 * Путь считается от письма и имени файла, без времени: повторный проход по
 * тому же письму пишет в тот же объект, а не копит копии.
 */
function storagePath(emailId: number | string, fileName: string): string {
    return `email-files/${safeStorageSegment(String(emailId), 40)}/${safeStorageSegment(fileName)}`;
}

function metaList(meta: unknown): StoredAttachment[] {
    if (!Array.isArray(meta)) return [];
    return meta.map((item: any) => ({
        filename: String(item?.filename ?? '').trim() || 'Без имени',
        contentType: item?.contentType ?? null,
        size: typeof item?.size === 'number' ? item.size : null,
        storagePath: item?.storagePath ?? undefined,
    }));
}

/**
 * Номер заказа письма: по отметке приёма, по уже проставленной связке с
 * заказом или по цепочке ответов.
 *
 * Связку `linked_order_id` ставит приём почты, когда письмо — ответ по
 * существующему заказу. Без неё вложения таких писем оставались без заказа:
 * `findOrderByOurReply` ищет по нашим исходящим, а клиент мог ответить на
 * письмо, которого в этой цепочке нет.
 */
async function orderOfLetter(letter: any): Promise<string | null> {
    if (letter.created_crm_order_number) return String(letter.created_crm_order_number);

    if (letter.linked_order_id) {
        const { data } = await supabase
            .from('orders')
            .select('number')
            .eq('order_id', letter.linked_order_id)
            .maybeSingle();
        if ((data as any)?.number) return String((data as any).number);
    }

    const linked = await findOrderByOurReply(letter);
    return linked ? linked.number : null;
}

/**
 * Логотип нашей подписи. В нашем письме он вшит в текст и отсеивается как
 * картинка подписи, а в ответе клиента почтовая программа превращает его в
 * обычное вложение `zmk.jpg` / `image001.jpg` — и он ложился в файлы заказа
 * (доработка 111, заказ 53865). Сравниваем по содержимому: имя меняется, а
 * картинка та же. Сменили логотип в подписи — добавьте сюда его сумму.
 */
const OUR_SIGNATURE_IMAGES = new Set<string>([
    '4236126e426c27d45ee99437ca16a6a143827732055c3f7ae7199107e273d860',
]);

/** Это картинка нашей подписи, а не файл клиента. */
export function isOurSignatureImage(bytes: Uint8Array | Buffer): boolean {
    return OUR_SIGNATURE_IMAGES.has(fileSha256(bytes));
}

/** Контрольная сумма содержимого файла: по ней отличаем новую версию от повтора. */
export function fileSha256(bytes: Uint8Array | Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Сумма файла, который уже лежит в заказе. Строки, записанные до 03.12.2026,
 * суммы не хранят — считаем её по файлу из хранилища один раз и запоминаем.
 * Файл не скачался — сумму не знаем, и считаем его повтором: лишняя строка
 * хуже, чем отложенная до следующего письма версия.
 */
async function knownFileSha(row: { id: number; content_sha256: string | null; storage_bucket: string | null; storage_path: string | null }): Promise<string | null> {
    if (row.content_sha256) return row.content_sha256;
    if (!row.storage_path) return null;

    const { data, error } = await supabase.storage.from(row.storage_bucket || BUCKET).download(row.storage_path);
    if (error || !data) return null;

    const sha = fileSha256(Buffer.from(await data.arrayBuffer()));
    await supabase.from('order_files').update({ content_sha256: sha }).eq('id', row.id);
    return sha;
}

/**
 * Записать файл в заказ, если такого там ещё нет. Возвращает, завелась ли
 * новая строка: вызывающий отличает «положили» от «уже было».
 *
 * Наружу эту функцию зовёт докачка вложений по тегу темы
 * (`lib/email/order-files-from-mail.ts`) — писатель в `order_files` один.
 *
 * Проверка плюс уникальный индекс в базе: проверка объясняет человеку, индекс
 * не пускает при одновременных проходах.
 */
export async function attachMailFileToOrder(params: {
    orderNumber: string;
    fileName: string;
    contentType: string | null;
    size: number;
    path: string;
    fromName: string | null;
    /** Когда пришло письмо: в списке файлов показываем эту дату, а не момент записи. */
    sourceAt?: string | null;
    /** Чем подписать источник в списке файлов. По умолчанию — вложение письма. */
    note?: string;
    /**
     * Контрольная сумма содержимого. Клиент присылает исправленную
     * спецификацию под тем же именем, и размер у неё часто тот же — повтором
     * считаем только файл с тем же содержимым (доработка 100, заказ 900547).
     */
    sha256: string;
}): Promise<boolean> {
    const { data: sameName } = await supabase
        .from('order_files')
        .select('id, content_sha256, storage_bucket, storage_path')
        .eq('order_number', params.orderNumber)
        .eq('file_name', params.fileName)
        .eq('size_bytes', params.size)
        .is('deleted_at', null)
        .limit(20);

    for (const row of (sameName ?? []) as any[]) {
        const sha = await knownFileSha(row);
        if (sha === null || sha === params.sha256) return false;
    }

    const { error } = await supabase.from('order_files').insert({
        order_number: params.orderNumber,
        file_name: params.fileName,
        content_type: params.contentType,
        size_bytes: params.size,
        storage_bucket: BUCKET,
        storage_path: params.path,
        note: params.note ?? 'Вложение письма',
        uploaded_by: params.fromName || 'Письмо клиента',
        source_at: params.sourceAt ?? null,
        content_sha256: params.sha256,
    });

    // Уникальный индекс сработал — значит файл уже в заказе, и это не ошибка.
    if (error && !String(error.message).includes('duplicate key')) {
        console.warn('[email-attachments] файл не записан в заказ:', params.fileName, error.message);
    }

    return !error;
}

export type SaveResult = { letters: number; files: number; skipped: number };

/**
 * Забрать вложения у писем, которые ещё не разобраны.
 *
 * Берём небольшими порциями: вложения тяжёлые, а у крона есть потолок времени.
 */
export async function storePendingAttachments(limit = 10): Promise<SaveResult> {
    const result: SaveResult = { letters: 0, files: 0, skipped: 0 };

    const { data: letters } = await supabase
        .from('incoming_emails')
        .select('id, imap_uid, folder, from_email, from_name, attachments_meta, created_crm_order_number, linked_order_id, in_reply_to, email_refs')
        .eq('has_attachments', true)
        .is('attachments_stored_at', null)
        .order('received_at', { ascending: false })
        .limit(limit);

    /**
     * Одно соединение на весь проход: раньше на каждое письмо открывалось
     * своё, и ящик видел от нас десятки входов в час (см. `openImapSession`).
     */
    const session = await openImapSession();

    try {
        for (const letter of (letters ?? []) as any[]) {
            const uid = Number(letter.imap_uid);
            if (!Number.isFinite(uid)) {
                // Без номера в ящике файл не достать: помечаем разобранным, чтобы
                // проход не упирался в него вечно.
                await supabase.from('incoming_emails')
                    .update({ attachments_stored_at: new Date().toISOString() })
                    .eq('id', letter.id);
                result.skipped += 1;
                continue;
            }

            let content: Awaited<ReturnType<typeof fetchEmailContentByUid>> = null;
            try {
                content = await fetchEmailContentByUid(uid, letter.folder || 'INBOX', session ?? undefined);
            } catch (error) {
                // Ящик недоступен — попробуем в следующий раз, отметку не ставим.
                console.warn('[email-attachments] письмо не прочиталось:', letter.id, error);
                continue;
            }

            if (!content) {
                // Письма в ящике уже нет: его удалили или перенесли. Файлы потеряны,
                // и делать вид, что они есть, не нужно.
                await supabase.from('incoming_emails')
                    .update({ attachments_stored_at: new Date().toISOString() })
                    .eq('id', letter.id);
                result.skipped += 1;
                continue;
            }

            const orderNumber = await orderOfLetter(letter);
            const meta = metaList(letter.attachments_meta);
            const saved: StoredAttachment[] = [];

            /**
             * Картинки подписи файлами заказа не считаем.
             *
             * В письме логотип и кнопка каталога — такие же вложения, и при
             * массовом переносе старой переписки (27.10.2026) они завалили бы
             * список файлов: из тридцати проверенных писем вложения есть у
             * двадцати девяти, и у большинства это подпись.
             */
            const worth = content.attachments.filter((a) => !a.related && !(a.content && isOurSignatureImage(a.content)));

            for (const attachment of worth) {
                const fileName = String(attachment.filename ?? '').trim() || 'Без имени';
                const bytes = attachment.content;

                if (!bytes?.length || bytes.length > MAX_BYTES) {
                    saved.push({ filename: fileName, contentType: attachment.contentType ?? null, size: bytes?.length ?? null });
                    result.skipped += 1;
                    continue;
                }

                const path = storagePath(letter.id, fileName);
                const upload = await supabase.storage.from(BUCKET).upload(path, new Uint8Array(bytes), {
                    contentType: attachment.contentType || 'application/octet-stream',
                    upsert: true,
                });

                if (upload.error) {
                    console.warn('[email-attachments] файл не сохранился:', fileName, upload.error.message);
                    continue;
                }

                saved.push({
                    filename: fileName,
                    contentType: attachment.contentType ?? null,
                    size: bytes.length,
                    storagePath: path,
                });
                result.files += 1;

                if (orderNumber) {
                    await attachMailFileToOrder({
                        orderNumber,
                        fileName,
                        contentType: attachment.contentType ?? null,
                        size: bytes.length,
                        path,
                        fromName: letter.from_name || letter.from_email || null,
                        sourceAt: content.receivedAt,
                        sha256: fileSha256(bytes),
                    });
                }
            }

            /**
             * Опись переписываем сохранённой: в ней те же файлы, но уже с путём в
             * хранилище. Если какое-то вложение забрать не вышло, старая опись
             * остаётся — человек видит, что файл был.
             */
            await supabase
                .from('incoming_emails')
                .update({
                    attachments_meta: saved.length ? saved : meta,
                    attachments_stored_at: new Date().toISOString(),
                })
                .eq('id', letter.id);

            result.letters += 1;
        }

        /**
         * Наши письма из папки «Отправленные» — в том же заходе и на том же
         * соединении: счёт и КП уходили вложением, и в файлах заказа их не
         * было (Андрей 27.10.2026).
         */
        const sent = await storeOutgoing(limit, session);
        result.letters += sent.letters;
        result.files += sent.files;
        result.skipped += sent.skipped;
    } finally {
        // Соединение закрываем всегда: брошенная сессия у Яндекса живёт
        // минутами и считается занятой.
        await session?.close();
    }

    return result;
}

/**
 * Вложения наших исходящих писем.
 *
 * Берём из папки «Отправленные» по UID письма, кладём в хранилище и
 * регистрируем файлом заказа: заказ у письма уже известен — его проставил
 * перенос переписки (`order_number`).
 *
 * Отдельная отметка `attachments_stored_at` не даёт перечитывать одно и то же
 * письмо каждые десять минут.
 */
async function storeOutgoing(limit: number, session: Awaited<ReturnType<typeof openImapSession>>): Promise<SaveResult> {
    const result: SaveResult = { letters: 0, files: 0, skipped: 0 };
    if (!session) return result;

    const { data: letters } = await supabase
        .from('outgoing_emails')
        .select('id, imap_uid, folder, from_email, subject, order_number')
        .eq('has_attachments', true)
        .is('attachments_stored_at', null)
        .not('order_number', 'is', null)
        .order('sent_at', { ascending: false })
        .limit(limit);

    for (const letter of ((letters ?? []) as any[])) {
        const uid = Number(letter.imap_uid);
        const done = () => supabase
            .from('outgoing_emails')
            .update({ attachments_stored_at: new Date().toISOString() })
            .eq('id', letter.id);

        if (!Number.isFinite(uid)) {
            await done();
            result.skipped += 1;
            continue;
        }

        let content: Awaited<ReturnType<typeof fetchEmailContentByUid>> = null;
        try {
            content = await fetchEmailContentByUid(uid, letter.folder || 'Sent', session);
        } catch (error) {
            // Ящик недоступен — вернёмся к письму следующим заходом.
            console.warn('[email-attachments] исходящее не прочиталось:', letter.id, error);
            continue;
        }

        if (!content) {
            // Письма в папке больше нет: вложения потеряны, ждать их незачем.
            await done();
            result.skipped += 1;
            continue;
        }

        // Картинки подписи файлами заказа не делаем — их в наших письмах больше всего.
        for (const attachment of content.attachments.filter((a) => !a.related && !(a.content && isOurSignatureImage(a.content)))) {
            const fileName = String(attachment.filename ?? '').trim() || 'Без имени';
            const bytes = attachment.content;

            if (!bytes?.length || bytes.length > MAX_BYTES) {
                result.skipped += 1;
                continue;
            }

            const path = `email-files/sent-${safeStorageSegment(String(letter.id), 40)}/${safeStorageSegment(fileName)}`;
            const upload = await supabase.storage.from(BUCKET).upload(path, new Uint8Array(bytes), {
                contentType: attachment.contentType || 'application/octet-stream',
                upsert: true,
            });

            if (upload.error) {
                console.warn('[email-attachments] наш файл не сохранился:', fileName, upload.error.message);
                result.skipped += 1;
                continue;
            }

            const written = await attachMailFileToOrder({
                orderNumber: String(letter.order_number),
                fileName,
                contentType: attachment.contentType ?? null,
                size: bytes.length,
                path,
                fromName: 'Наше письмо',
                sourceAt: content.receivedAt,
                sha256: fileSha256(bytes),
            });

            if (written) result.files += 1;
            else result.skipped += 1;
        }

        await done();
        result.letters += 1;
    }

    return result;
}
