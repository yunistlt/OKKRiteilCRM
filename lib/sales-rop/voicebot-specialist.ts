/**
 * Логист и специалист по рекламациям на входящих Василисы (владелец 22.12.2026).
 *
 * Повод: 22.12 в 07:22 клиент с заказом в производстве звонил дважды, логист ещё не
 * работал, клиент положил трубку — и об этом никто не узнал.
 *
 *   • не рабочие часы или человек на другой линии — Василиса не переводит, а сразу
 *     спрашивает, что передать;
 *   • разговор со специалистом не состоялся — ему сообщение в чат ЦехУспеха;
 *     ЦехУспех не принял — сообщение получает менеджер заказа.
 *
 * Доставка — в общий чат «Отгрузки» (владелец 22.12.2026), рекламации — лично.
 * Кому писать и часы — настройки (voicebot_*_chat, voicebot_specialist_hours).
 */
import { supabase } from '@/utils/supabase';
import { sendNotification } from '@/lib/notify/send';
import { sendTsehChat } from '@/lib/tseh-chat';
import { isWorkTime, type WorkHours } from '@/lib/sales-rop/missed-calls-rules';
import { isWorkingDay, loadWorkCalendar } from '@/lib/sales-rop/workdays';
import { freeExtensions, type BotResultInput } from '@/lib/sales-rop/voicebot';
import type { ServiceKind, StaffMember, TransferRoute } from '@/lib/sales-rop/voicebot-rules';

export type Specialist = { ext: string | null; name: string; available: boolean };

/** Молчаливые звонки с одного номера подряд — одно сообщение, а не три. */
const SILENT_REPEAT_MINUTES = 30;

/** «8-17» → часы; пусто или не разобрать — null (ограничения нет). */
export function parseSpecialistHours(raw: unknown): WorkHours | null {
    const m = String(raw ?? '').trim().match(/^(\d{1,2})\s*[-–—]\s*(\d{1,2})$/);
    if (!m) return null;
    const [startHour, endHour] = [Number(m[1]), Number(m[2])];
    return startHour < endHour && endHour <= 24 ? { startHour, endHour } : null;
}

async function settings(keys: string[]): Promise<Map<string, string>> {
    const { data } = await supabase.from('sales_rop_settings').select('key, value').in('key', keys);
    return new Map(((data ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '').trim()]));
}

/** Кто из специалистов сейчас может взять трубку. Проверка не прошла — соединяем, как раньше. */
export async function loadSpecialists(
    routes: Record<TransferRoute, string[]>,
    staff: StaffMember[],
    now: Date,
    /** Звонит по заказу к специалисту — тогда смотрим и занятость линии. Остальным её проверят при переводе. */
    checkBusy = true,
): Promise<Record<ServiceKind, Specialist>> {
    const ext = { shipping: routes.shipping[0] ?? null, complaint: routes.complaint[0] ?? null };
    let open = true;
    let free: string[] | null = null;
    try {
        const hours = parseSpecialistHours((await settings(['voicebot_specialist_hours'])).get('voicebot_specialist_hours'));
        if (hours) {
            const day = new Date(now.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
            open = isWorkTime(now, hours) && isWorkingDay(day, await loadWorkCalendar());
        }
        const list = [ext.shipping, ext.complaint].filter((x): x is string => Boolean(x));
        if (checkBusy && open && list.length) free = (await freeExtensions(list)).free;
    } catch (e: any) {
        console.warn('[voicebot-specialist] проверка не прошла:', e?.message);
    }
    const one = (x: string | null): Specialist => ({
        ext: x,
        name: staff.find((m) => m.ext === x)?.name ?? '',
        available: Boolean(x) && open && (!free || free.includes(x as string)),
    });
    return { shipping: one(ext.shipping), complaint: one(ext.complaint) };
}

export type SpecialistOrder = { number: string; customer: string | null; managerId: number | null };

/** Текст специалисту: кто звонил, по какому заказу и что хотел. */
export function specialistMessage(p: {
    service: ServiceKind;
    phone: string;
    at: string;
    order: SpecialistOrder | null;
    facts: BotResultInput['facts'];
}): string {
    const f = p.facts ?? {};
    const time = new Date(new Date(p.at).getTime() + 3 * 3600e3).toISOString().slice(11, 16);
    // Вид «вопрос» бывает только у входящих, в общем типе итога его нет.
    const question = String(f.kind) === 'question' ? f.summary : '';
    return [
        `📞 Перезвоните клиенту${p.service === 'complaint' ? ' по рекламации' : ''}. Звонил в ${time} МСК, соединить ${p.service === 'complaint' ? 'со специалистом по рекламациям' : 'с логистом'} не получилось.`,
        p.order && `Заказ: ${p.order.number}${p.order.customer ? `, ${p.order.customer}` : ''}`,
        `Телефон: ${p.phone}`,
        f.name && `Имя: ${f.name}`,
        !p.order && f.company && `Компания: ${f.company}`,
        question ? `Вопрос: ${question}` : 'Вопрос клиент не назвал.',
        !question && f.summary && `Из разговора: ${f.summary}`,
        question && f.details && `Подробности: ${f.details}`,
        f.callback && `Когда и куда перезвонить: ${f.callback}`,
        'Звонок приняла Василиса.',
    ].filter(Boolean).join('\n');
}

/** Уже писали об этом номере только что? Запрос узкий: вид события и последние полчаса. */
async function toldRecently(phoneKey: string, now: Date): Promise<boolean> {
    if (!phoneKey) return false;
    const { data } = await supabase
        .from('sales_rop_now_event')
        .select('id')
        .eq('kind', 'inbound_bot_result')
        .gte('created_at', new Date(now.getTime() - SILENT_REPEAT_MINUTES * 60e3).toISOString())
        .eq('payload->>phone_key', phoneKey)
        .eq('payload->>decision', 'notify_specialist')
        .limit(1);
    return (data ?? []).length > 0;
}

export async function notifySpecialist(p: {
    taskId: number;
    service: ServiceKind;
    phoneKey: string;
    orderId: number | null;
    /** Клиент назвал вопрос. */
    question: boolean;
    text: (order: SpecialistOrder | null) => string;
    now: Date;
}): Promise<{ reason: string; managerId: number | null }> {
    let managerId: number | null = null;
    try {
        if (!p.question && (await toldRecently(p.phoneKey, p.now))) {
            return { reason: 'специалисту уже написали об этом номере', managerId };
        }
        let order: SpecialistOrder | null = null;
        if (p.orderId) {
            const { data } = await supabase.from('orders').select('number, customer_name, manager_id').eq('id', p.orderId).maybeSingle();
            const o = data as any;
            if (o) order = { number: String(o.number), customer: o.customer_name || null, managerId: o.manager_id ? Number(o.manager_id) : null };
        }
        managerId = order?.managerId ?? null;
        const text = p.text(order);
        const key = `voicebot_${p.service}_chat`;
        const recipient = (await settings([key])).get(key) ?? '';
        const sent = recipient
            ? await sendTsehChat({ recipient, text, requestId: `okk-inbound-${p.taskId}`, orderNumber: order?.number })
            : { ok: false, error: 'в настройках не указано, кому писать' };
        if (sent.ok) return { reason: `написали в ЦехУспех: ${recipient}`, managerId };

        console.warn('[voicebot-specialist] чат ЦехУспеха:', sent.error);
        const who = p.service === 'complaint' ? 'специалисту по рекламациям' : 'логисту';
        await sendNotification('sales.missed_call_dm', `${text}\n\nПередайте ${who}: в чат ЦехУспеха сообщение не ушло.`, {
            managerId,
            fallbackToGroup: true,
        });
        return { reason: `в ЦехУспех не ушло (${sent.error}), написали менеджеру`, managerId };
    } catch (e: any) {
        console.warn('[voicebot-specialist] сообщение не ушло:', e?.message);
        return { reason: `сообщение не ушло: ${e?.message ?? 'ошибка'}`, managerId };
    }
}
