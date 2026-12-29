/**
 * Контакт с клиентом из его карточки: звонок, письмо и итог контакта.
 *
 * Андрей 11.12.2026: «в плане дня есть развитие клиента, и мы даём менеджеру
 * карточку клиента, но из неё невозможно позвонить или отправить письмо —
 * только из заказа. Менеджер в ловушке». Развитие — разговор с компанией, а не
 * по старому заказу, поэтому звонок и письмо отсюда привязываются к клиенту
 * (`clients.id`), а не к заказу.
 *
 * Задача развития в плане дня закрывается, когда за день есть звонок (состоялся
 * разговор) или письмо из карточки И итог контакта: комментарий и дата
 * следующего контакта. Считает это функция базы `sales_rop_touches` — одна на
 * «Мой день», бота-РОПа и сводку команды (миграция 20261211_client_contact_from_card).
 */
import { supabase } from '@/utils/supabase';
import { sendTrackedEmail } from '@/lib/email';
import { isNoReplyAddress, splitAddresses } from '@/lib/order-mail/recipients';
import { decodeHtmlEntities } from '@/lib/email/html-text';
import { letterMarks, type LetterMarks } from '@/lib/email/letter-marks';
import { writeClientHistory } from '@/lib/own-crm/client-history';
import { ownPhoneFailure } from '@/lib/calls/own-phone';

/** Кто сделал — по-человечески: фамилия и имя, а не логин. */
export function actorName(user: { last_name?: string | null; first_name?: string | null; username?: string | null; email?: string | null } | null | undefined): string | null {
    if (!user) return null;
    return [user.last_name, user.first_name].filter(Boolean).join(' ') || user.username || user.email || null;
}

/** Ключ клиента в снимке отношений: ИНН, а без него — номер карточки. */
export async function clientRelationKey(clientId: number): Promise<string | null> {
    const { data } = await supabase.from('clients').select('id, inn').eq('id', clientId).maybeSingle();
    if (!data) return null;
    const inn = String((data as any).inn ?? '').trim();
    return inn || `cust:${clientId}`;
}

/** Звонок набран из карточки клиента — привязываем к клиенту. */
export async function bindCallToClient(input: {
    callId: string;
    clientId: number;
    managerId: number | null;
    phone: string;
    by: string | null;
}): Promise<void> {
    const { error } = await supabase.from('client_call_bindings').upsert(
        {
            // Прописными: Телфин отдаёт один и тот же звонок в разном регистре.
            call_key: String(input.callId).toUpperCase(),
            client_id: input.clientId,
            manager_id: input.managerId,
            phone: input.phone,
            bound_by: input.by,
        },
        { onConflict: 'call_key' },
    );
    if (error) throw new Error(`Звонок пошёл, но к клиенту не привязался: ${error.message}`);
}

/**
 * Звонок привязан к клиенту — к заказу его автоматом не цепляем: менеджер
 * звонил компании, а не по заказу.
 */
export async function isCallBoundToClient(callId: string): Promise<boolean> {
    const { data } = await supabase
        .from('client_call_bindings')
        .select('call_key')
        .eq('call_key', String(callId).toUpperCase())
        .maybeSingle();
    return Boolean(data);
}

function htmlToText(html: string): string {
    return String(html || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole) => decodeHtmlEntities(whole).replace(/ /g, ' '))
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export class ClientLetterProblem extends Error {}

/**
 * Письмо клиенту из его карточки. Уходит с общего ящика, как и письма по
 * заказу, копия ложится в «Отправленные». Тега заказа в теме нет: письмо про
 * компанию. Ответ клиента разбирает автоприём почты как обычное письмо — если
 * клиент пришлёт запрос, заявка заведётся сама.
 */
export async function sendClientLetter(input: {
    clientId: number;
    to: string;
    cc?: string[];
    subject: string;
    html: string;
    fromName?: string;
    sentBy: string | null;
    /** Одно нажатие «Отправить» — одно письмо. */
    clientKey?: string | null;
}): Promise<{ duplicate: boolean; appendedToSent: boolean }> {
    const recipients = splitAddresses(input.to);
    const robot = [...recipients, ...(input.cc ?? [])].find((address) => isNoReplyAddress(address));
    if (robot) {
        throw new ClientLetterProblem(`${robot} — служебный ящик уведомлений, письма он не принимает.`);
    }

    if (input.clientKey) {
        const { data: same } = await supabase
            .from('client_email_sends')
            .select('id')
            .eq('client_key', input.clientKey)
            .maybeSingle();
        if (same) return { duplicate: true, appendedToSent: true };
    }

    const result = await sendTrackedEmail({
        to: recipients.join(', '),
        cc: input.cc,
        subject: input.subject.trim(),
        html: input.html,
        fromName: input.fromName,
    });

    if (!result.sent) {
        throw new ClientLetterProblem(result.error === 'smtp_not_configured'
            ? 'Почта не настроена — письмо не отправлено'
            : `Письмо не ушло: ${result.error || 'почтовый сервер отказал'}`);
    }

    const { error } = await supabase.from('client_email_sends').insert({
        client_id: input.clientId,
        to_email: recipients.join(', '),
        cc_emails: input.cc?.length ? input.cc : null,
        subject: result.subject,
        body_html: input.html,
        body_text: htmlToText(input.html),
        message_id: result.messageId ?? null,
        tracked: Boolean(result.messageId),
        appended_to_sent: Boolean(result.appendedToSent || result.appendQueued),
        sent_by: input.sentBy,
        client_key: input.clientKey ?? null,
    });
    // Письмо уже у клиента — врать «не ушло» нельзя, но и молчать тоже.
    if (error) console.error('[client-letter] отправлено, но не записано:', error.message);

    return { duplicate: false, appendedToSent: Boolean(result.appendedToSent || result.appendQueued) };
}

const ruDate = (iso: string | null) => (iso ? String(iso).slice(0, 10).split('-').reverse().join('.') : null);

/** Сегодняшняя дата по Москве: менеджеры работают по ней. */
export function todayMsk(now = new Date()): string {
    return new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 10);
}

/**
 * Итог контакта: что сказали и когда связаться снова.
 *
 * Дата ложится в снимок отношений с клиентом и помечается как поставленная
 * человеком — ночной пересчёт её не трогает, пока она не наступила. До этой
 * даты клиент в план развития не придёт.
 */
export async function saveContactNote(input: {
    clientId: number;
    comment: string;
    nextContactAt: string;
    author: string | null;
    authorRole?: string | null;
    /** Кто записал: ему клиент вернётся в назначенный день. */
    managerId?: number | null;
    /** «Перенести без звонка»: задача дня закрыта, контактом не считается. */
    withoutCall?: boolean;
}): Promise<{ relationUpdated: boolean }> {
    const comment = input.comment.trim();
    if (!comment) throw new ClientLetterProblem('Напишите комментарий: чем закончился разговор');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.nextContactAt)) {
        throw new ClientLetterProblem('Укажите дату следующего контакта');
    }
    if (input.nextContactAt <= todayMsk()) {
        throw new ClientLetterProblem('Дата следующего контакта должна быть позже сегодняшней');
    }

    const { error } = await supabase.from('client_contact_notes').insert({
        client_id: input.clientId,
        comment,
        next_contact_at: input.nextContactAt,
        author: input.author,
        manager_id: input.managerId ?? null,
        without_call: Boolean(input.withoutCall),
    });
    if (error) throw new Error(`Итог не сохранился: ${error.message}`);

    const key = await clientRelationKey(input.clientId);
    let relationUpdated = false;
    let before: string | null = null;
    if (key) {
        const { data: row } = await supabase
            .from('sales_client_relation')
            .select('next_contact_at')
            .eq('client_key', key)
            .maybeSingle();
        before = (row as any)?.next_contact_at ?? null;
        const { data: updated, error: relError } = await supabase
            .from('sales_client_relation')
            .update({ next_contact_at: input.nextContactAt, next_contact_manual: true })
            .eq('client_key', key)
            .select('client_key');
        if (relError) console.error('[client-contact] дата в отношения не легла:', relError.message);
        relationUpdated = Boolean(updated?.length);
    }

    await writeClientHistory(
        input.clientId,
        [
            { field: 'Следующий контакт', oldValue: ruDate(before), newValue: ruDate(input.nextContactAt) },
            { field: input.withoutCall ? 'Перенесено без звонка' : 'Итог контакта', oldValue: null, newValue: comment },
        ],
        { name: input.author, role: input.authorRole ?? null },
    );

    return { relationUpdated };
}

export type ClientContactEvent = {
    at: string;
    kind: 'call' | 'letter' | 'note';
    /** Строка для человека: «Звонок на +7…, разговор 2 мин 10 с». */
    text: string;
    by: string | null;
    /** Для итога — дата следующего контакта. */
    nextContactAt?: string | null;
    /** Для звонка — дозвонились ли. */
    answered?: boolean;
    /** Для звонка — куда звонили: по нему отмечают «не тот номер». */
    phone?: string | null;
    /** Для звонка — запись разговора. */
    recordingUrl?: string | null;
    /** Для письма — открыл ли клиент; null — письмо ушло без отметки. */
    marks?: LetterMarks | null;
};

function duration(seconds: number | null): string {
    if (!seconds) return '';
    return seconds < 60 ? `${seconds} с` : `${Math.floor(seconds / 60)} мин ${seconds % 60} с`;
}

/** Что делали из карточки клиента: звонки, письма, итоги — одной лентой. */
export async function loadClientContactLog(clientId: number, limit = 30): Promise<ClientContactEvent[]> {
    const [callsRes, lettersRes, notesRes, requestsRes] = await Promise.all([
        supabase
            .from('client_call_bindings')
            .select('call_key, phone, bound_by, bound_at')
            .eq('client_id', clientId)
            .order('bound_at', { ascending: false })
            .limit(limit),
        supabase
            .from('client_email_sends')
            .select('to_email, subject, sent_by, created_at, tracked, opened_at, catalog_at')
            .eq('client_id', clientId)
            .order('created_at', { ascending: false })
            .limit(limit),
        supabase
            .from('client_contact_notes')
            .select('comment, next_contact_at, author, created_at, without_call')
            .eq('client_id', clientId)
            .order('created_at', { ascending: false })
            .limit(limit),
        // Заявки на письмо, которые ждут разговора или не ушли.
        supabase
            .from('system_jobs')
            .select('status, created_at, result, last_error, payload')
            .eq('job_type', 'dev_letter')
            .eq('payload->>clientId', String(clientId))
            .order('created_at', { ascending: false })
            .limit(5),
    ]);

    const calls = (callsRes.data ?? []) as any[];
    // Состоялся ли разговор — правило одно на систему: длительность в CDR или
    // запись. Ног у звонка несколько, берём лучшую.
    const talk = new Map<string, { answered: boolean; durationSec: number | null; ownPhone?: boolean; recordingUrl: string | null }>();
    if (calls.length) {
        const keys = calls.map((c) => String(c.call_key));
        const { data: raw } = await supabase
            .from('raw_telphin_calls')
            .select('telphin_call_id, duration_sec, recording_url, raw_payload')
            .in('telphin_call_id', [...keys, ...keys.map((k) => k.toLowerCase())]);
        for (const row of (raw ?? []) as any[]) {
            const key = String(row.telphin_call_id).toUpperCase();
            const cdr = Array.isArray(row.raw_payload?.cdr) ? row.raw_payload.cdr : [];
            const answered = Boolean(row.recording_url) || cdr.some((c: any) => Number(c?.duration ?? 0) > 0);
            const prev = talk.get(key);
            const sec = row.duration_sec ?? null;
            // Запись может лежать не на той ноге, что длиннее, — не теряем её.
            const recordingUrl = row.recording_url ?? prev?.recordingUrl ?? null;
            if (prev) prev.recordingUrl = recordingUrl;
            if (!prev || (answered && !prev.answered) || (sec ?? 0) > (prev.durationSec ?? 0)) {
                talk.set(key, {
                    answered: answered || Boolean(prev?.answered),
                    durationSec: sec ?? prev?.durationSec ?? null,
                    ownPhone: ownPhoneFailure(row.raw_payload) !== null,
                    recordingUrl,
                });
            }
        }
    }

    const events: ClientContactEvent[] = [
        ...calls.map((c) => {
            const t = talk.get(String(c.call_key));
            const answered = Boolean(t?.answered);
            return {
                at: String(c.bound_at),
                kind: 'call' as const,
                text: `Звонок на ${c.phone ?? 'номер не записан'} — ${answered
                    ? `разговор ${duration(t?.durationSec ?? null) || 'состоялся'}`
                    : t?.ownPhone ? 'не ответил телефон менеджера, клиенту не звонили' : 'без разговора'}`,
                by: c.bound_by ?? null,
                answered,
                phone: c.phone ?? null,
                recordingUrl: t?.recordingUrl ?? null,
            };
        }),
        ...((lettersRes.data ?? []) as any[]).map((l) => ({
            at: String(l.created_at),
            kind: 'letter' as const,
            text: `Письмо на ${l.to_email}: «${l.subject}»`,
            by: l.sent_by ?? null,
            marks: letterMarks(l),
        })),
        ...((requestsRes.data ?? []) as any[])
            .filter((j) => !(j.status === 'completed' && j.result?.ok))
            .map((j) => ({
                at: String(j.created_at),
                kind: 'letter' as const,
                text: j.status === 'completed' || j.status === 'dead_letter'
                    ? `Письмо по заявке не ушло: ${j.result?.reason ?? j.last_error ?? 'причина не записана'}`
                    : 'Заявка на письмо принята — уйдёт, когда разговор придёт из телефонии',
                by: j.payload?.sentBy ?? null,
            })),
        ...((notesRes.data ?? []) as any[]).map((n) => ({
            at: String(n.created_at),
            kind: 'note' as const,
            text: n.without_call ? `Перенесено без звонка: ${n.comment}` : String(n.comment),
            by: n.author ?? null,
            nextContactAt: n.next_contact_at ?? null,
        })),
    ];

    return events.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}
