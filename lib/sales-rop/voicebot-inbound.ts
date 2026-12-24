/**
 * Василиса принимает входящие звонки (владелец 21.12.2026, вариант А): трубку
 * первой берёт она, пропущенных быть не должно.
 *
 *   1. Телфин спрашивает секретаря (`/api/telphin/secretary?mode=by_caller`), куда
 *      перевести звонок. Входящие Василисы включены, её сервер на связи и не
 *      перегружен — отвечаем её добавочным (`voicebot_inbound_extension`).
 *      Иначе — как раньше: хозяину клиента, специалисту или в общую очередь.
 *   2. Сервер Василисы, пока у клиента идут гудки, спрашивает нас, кто звонит
 *      (`claimInbound`): хозяин клиента, заказ в рекламации или в производстве,
 *      сотрудники с добавочными. Звонок отмечаем событием inbound_bot_call.
 *   3. Свой клиент — она сразу переводит его на менеджера, ни о чём не спрашивая.
 *      Менеджер не взял — клиент возвращается к ней, она выясняет, что нужно, и
 *      решает: заявка или перевод нужному сотруднику.
 *   4. Итог (`saveInboundResult`) — событие inbound_bot_result; нужна продукция —
 *      заявка на хозяина клиента или по правилу распределения, менеджеру сообщение.
 *   5. Заказ в производстве / рекламации (владелец 22.12.2026): специалиста нет на
 *      месте — Василиса не переводит, а сразу спрашивает, что передать. Разговор со
 *      специалистом не состоялся — ему сообщение в чат ЦехУспеха, даже если клиент
 *      отключился молча (voicebot-specialist.ts).
 *
 * Своих таблиц нет: события — в журнале «Моего дня», как у перезвонов.
 */
import { supabase } from '@/utils/supabase';
import { sendNotification } from '@/lib/notify/send';
import { loadOrderInfo } from '@/lib/sales-rop/voicebot-order-info';
import { loadProductionTerm } from '@/lib/sales-rop/production-term';
import { addEvent, markPhoneSpam } from '@/lib/sales-rop/missed-calls';
import { formatPhone } from '@/lib/sales-rop/missed-calls-rules';
import { findOwnerByCallerPhone, findServiceRoute } from '@/lib/secretary/core';
import { findOrdersByPhone } from '@/lib/orders-by-phone';
import { createBotInboundLead } from '@/lib/retailcrm/leads';
import { assignManagerForNewOrder } from '@/lib/own-crm/assign-manager';
import { freeExtensions, gptCost, leadOwner, loadStaff, loadTransferRoutes, withStaff, type BotResultInput } from '@/lib/sales-rop/voicebot';
import type { ServiceKind, StaffMember } from '@/lib/sales-rop/voicebot-rules';
import {
    loadSpecialists, notifySpecialist, specialistMessage, type Specialist,
} from '@/lib/sales-rop/voicebot-specialist';

export const EV_IN_CALL = 'inbound_bot_call';
export const EV_IN_RESULT = 'inbound_bot_result';

/** Сервер Василисы отмечается здесь каждые 20 с (диспетчер спрашивает задачу). */
const SEEN_KEY = 'voicebot_server.seen_at';
/** Пока диспетчер ведёт исходящий звонок, он не спрашивает — до 6 минут. Дольше молчит — сервер считаем упавшим. */
export const SERVER_SILENT_MINUTES = 8;
/** Входящий разговор, который ещё идёт: начат не раньше стольких минут назад и без итога. */
const ACTIVE_MINUTES = 6;

export type InboundSettings = { enabled: boolean; extension: string; max: number };

export async function loadInboundSettings(): Promise<InboundSettings> {
    const { data } = await supabase
        .from('sales_rop_settings')
        .select('key, value')
        .in('key', ['voicebot_inbound_enabled', 'voicebot_inbound_extension', 'voicebot_inbound_max']);
    const map = new Map(((data ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '').trim()]));
    const max = Number(map.get('voicebot_inbound_max'));
    return {
        enabled: map.get('voicebot_inbound_enabled') === 'true',
        extension: map.get('voicebot_inbound_extension') ?? '',
        max: Number.isFinite(max) && max > 0 ? max : 4,
    };
}

/** Сервер Василисы на связи: одна строка в sync_state, перезаписывается раз в 20 с. */
export async function markBotServerSeen(now = new Date()): Promise<void> {
    const at = now.toISOString();
    const { error } = await supabase.from('sync_state').upsert([{ key: SEEN_KEY, value: at, updated_at: at }], { onConflict: 'key' });
    if (error) console.warn('[voicebot-inbound] отметка сервера не записана:', error.message);
}

/** Чистое правило: отдавать ли звонок Василисе. */
export function inboundGate(
    s: InboundSettings,
    seenAt: string | null,
    active: number,
    now: Date,
): { ok: true } | { ok: false; reason: string } {
    if (!s.enabled) return { ok: false, reason: 'входящие Василисы выключены' };
    if (!/^\d{2,6}$/.test(s.extension)) return { ok: false, reason: 'не задан добавочный Василисы' };
    const seen = seenAt ? Date.parse(seenAt) : NaN;
    if (!Number.isFinite(seen) || now.getTime() - seen > SERVER_SILENT_MINUTES * 60e3) {
        return { ok: false, reason: 'сервер Василисы не на связи' };
    }
    if (active >= s.max) return { ok: false, reason: `Василиса уже говорит с ${active} клиентами` };
    return { ok: true };
}

/** Сколько входящих разговоров Василисы идёт сейчас. */
async function activeInbound(now: Date): Promise<number> {
    const since = new Date(now.getTime() - ACTIVE_MINUTES * 60e3).toISOString();
    const { data: calls } = await supabase.from('sales_rop_now_event').select('id').eq('kind', EV_IN_CALL).gte('created_at', since);
    const ids = ((calls ?? []) as any[]).map((r) => Number(r.id));
    if (!ids.length) return 0;
    const { data: done } = await supabase
        .from('sales_rop_now_event')
        .select('payload->>task_id')
        .eq('kind', EV_IN_RESULT)
        .gte('created_at', since);
    const finished = new Set(((done ?? []) as any[]).map((r) => Number(Object.values(r)[0])));
    return ids.filter((id) => !finished.has(id)).length;
}

/**
 * Добавочный Василисы, если звонок отдаём ей; null — звонок идёт как раньше.
 * Любая ошибка — null: живой клиент важнее, чем помощник.
 */
export async function inboundBotExtension(now = new Date()): Promise<{ extension: string | null; reason: string }> {
    try {
        const s = await loadInboundSettings();
        if (!s.enabled) return { extension: null, reason: 'входящие Василисы выключены' };
        const { data } = await supabase.from('sync_state').select('value').eq('key', SEEN_KEY).maybeSingle();
        const gate = inboundGate(s, (data as any)?.value ?? null, await activeInbound(now), now);
        return gate.ok ? { extension: s.extension, reason: 'Василиса' } : { extension: null, reason: gate.reason };
    } catch (e: any) {
        console.warn('[voicebot-inbound] проверка не прошла:', e?.message);
        return { extension: null, reason: 'ошибка проверки' };
    }
}

export type InboundTask = {
    id: number;
    inbound: true;
    phone: string;
    /** Номер уже есть в заказах. */
    known: boolean;
    /** Хозяин клиента, на которого можно перевести звонок. */
    owner: { id: number; ext: string; name: string; free: boolean } | null;
    service: ServiceKind | null;
    orderNumber: string | null;
    /** Что видно по заказу в ЦехУспехе: Василиса говорит это сама, если логист не взял трубку. */
    orderInfo: string | null;
    /** Ориентир срока для нового заказа словами; null — срок не называет. */
    productionTerm: string | null;
    transfer: Record<string, string[]>;
    staff: StaffMember[];
    /** Логист и специалист по рекламациям: как зовут и можно ли соединять сейчас. */
    specialists: Record<ServiceKind, Specialist>;
};

function firstName(full: string): string {
    return full.trim().split(/\s+/)[0] || '';
}

/** Кто звонит: сервер Василисы спрашивает, пока у клиента идут гудки. */
export async function claimInbound(p: { caller: string; callId?: string }, now = new Date()): Promise<{ task: InboundTask }> {
    const phone = p.caller.trim();
    const safe = async <T,>(f: () => Promise<T>, fallback: T): Promise<T> => {
        try {
            return await f();
        } catch (e: any) {
            console.warn('[voicebot-inbound] поиск клиента:', e?.message);
            return fallback;
        }
    };
    const { service, dealManagerId } = await safe(() => findServiceRoute(phone), { service: null, dealManagerId: null });
    const [owner, orders] = await Promise.all([
        // И у заказа в производстве: Василиса сначала узнаёт вопрос и может соединить с менеджером (Андрей 24.12.2026).
        safe(() => findOwnerByCallerPhone(phone, dealManagerId), null),
        safe(() => findOrdersByPhone(phone, { columns: 'id, number, created_at', limit: 1 }), [] as any[]),
    ]);
    const [routes, staff, orderInfo, productionTerm] = await Promise.all([
        loadTransferRoutes(owner?.id ?? null),
        loadStaff(),
        service?.service === 'shipping' ? loadOrderInfo(service.orderNumber, now) : Promise.resolve(null),
        loadProductionTerm(now),
    ]);
    const specialists = await loadSpecialists(routes, staff, now, Boolean(service));
    const transfer = withStaff(routes, staff);
    if (owner && !transfer[owner.extension]) transfer[owner.extension] = [owner.extension];
    const free = owner ? (await freeExtensions([owner.extension])).free.includes(owner.extension) : false;
    const last = (orders as any[])[0];
    const id = await addEvent(EV_IN_CALL, owner?.id ?? null, now.toISOString(), service?.orderId ?? (last ? Number(last.id) : null), {
        phone,
        phone_key: phone.replace(/\D/g, '').slice(-10),
        call_id: p.callId || null,
        owner_id: owner?.id ?? null,
        owner_ext: owner?.extension ?? null,
        owner_free: free,
        service: service?.service ?? null,
        order_number: service?.orderNumber ?? (last ? String(last.number ?? last.id) : null),
        known: Boolean(owner || last),
        order_info: orderInfo,
        production_term: productionTerm,
        claimed_at: now.toISOString(),
    });
    return {
        task: {
            id,
            inbound: true,
            phone,
            known: Boolean(owner || last),
            owner: owner ? { id: owner.id, ext: owner.extension, name: firstName(owner.name), free } : null,
            service: service?.service ?? null,
            orderNumber: service?.orderNumber ?? null,
            orderInfo,
            productionTerm,
            transfer,
            staff,
            specialists,
        },
    };
}

/** Чистое правило: что сделать по итогу разговора. */
export function inboundDecision(p: {
    kind: string | undefined;
    outcome: BotResultInput['outcome'];
    answeredBy?: string;
    answeredIsSales: boolean;
    known: boolean;
    service: string | null;
    /** Клиент просил менеджера продаж по имени, и с ним не соединили. */
    askedSales?: boolean;
}): 'lead' | 'lead_to_answered' | 'spam' | 'notify' | 'notify_specialist' | 'nothing' {
    if (p.kind === 'spam') return p.known ? 'nothing' : 'spam';
    if (p.kind === 'wrong') return 'nothing';
    if (p.outcome === 'transferred' && p.answeredBy) {
        // Соединила: новый номер с продавцом — заявка ему; свой клиент или специалист — разговор уже у человека.
        return !p.known && !p.service && p.answeredIsSales ? 'lead_to_answered' : 'nothing';
    }
    if (p.kind === 'client') return 'lead';
    // Звонил по заказу, а специалист не ответил: ему — вопрос или хотя бы «перезвоните», если клиент отключился молча.
    // Но если он просил своего менеджера — вопрос к менеджеру (Андрей 24.12.2026: Юлиан просил Евгению, а сообщение ушло логисту).
    if (p.service) return p.askedSales ? 'notify' : 'notify_specialist';
    return p.kind === 'question' ? 'notify' : 'nothing';
}

/** Итог входящего. null — это не входящий Василисы (решает вызывающий). */
export async function saveInboundResult(input: BotResultInput, now = new Date()): Promise<{ ok: boolean; reason?: string } | null> {
    const { data: call } = await supabase
        .from('sales_rop_now_event')
        .select('id, manager_id, order_id, payload, created_at')
        .eq('id', input.taskId)
        .eq('kind', EV_IN_CALL)
        .maybeSingle();
    if (!call) return null;
    const { data: was } = await supabase
        .from('sales_rop_now_event')
        .select('id')
        .eq('kind', EV_IN_RESULT)
        .eq('payload->>task_id', String(input.taskId))
        .limit(1);
    if ((was ?? []).length) return { ok: true, reason: 'итог уже записан' };

    const p = ((call as any).payload ?? {}) as Record<string, any>;
    const phone = String(p.phone ?? '');
    const ownerId = p.owner_id ? Number(p.owner_id) : null;
    const endedAt = input.endedAt ?? now.toISOString();
    const facts = input.facts ?? {};
    const dialog = input.dialog
        .filter((d) => (d.who === 'bot' || d.who === 'client') && d.text)
        .slice(0, 60)
        .map((d) => ({ who: d.who, text: String(d.text).slice(0, 500), t: d.t ?? null }));
    const answeredIsSales = input.answeredBy ? Boolean(await leadOwner(input.answeredBy)) : false;
    // Заказ клиента в производстве / рекламации — или Василиса сама соединяла с этим специалистом.
    const service: ServiceKind | null = p.service ?? input.service ?? null;
    const asked = input.asked && input.outcome !== 'transferred' ? await leadOwner(input.asked) : null;
    const decision = inboundDecision({
        kind: facts.kind,
        outcome: input.outcome,
        answeredBy: input.answeredBy,
        answeredIsSales,
        known: Boolean(p.known),
        service,
        askedSales: Boolean(asked),
    });

    let managerId: number | null = decision === 'notify' && asked ? asked.managerId : ownerId;
    let orderNumber: string | null = null;
    let reason = '';
    const summary = [facts.product && `Нужно: ${facts.product}`, facts.details, facts.company && `Компания: ${facts.company}`,
        facts.email && `Почта: ${facts.email}`, facts.callback && `Перезвонить: ${facts.callback}`, facts.summary]
        .filter(Boolean)
        .join('. ');
    try {
        if (decision === 'lead_to_answered') {
            const to = await leadOwner(input.answeredBy as string);
            managerId = to?.managerId ?? managerId;
            reason = to?.reason ?? '';
        } else if (decision === 'lead' && !managerId && !p.known) {
            // Знакомый номер без хозяина для перевода — менеджера найдёт сама заявка (хозяин карточки по телефону).
            const a = await assignManagerForNewOrder({});
            managerId = a.managerId;
            reason = `новая заявка — по правилу распределения: ${a.reason}`;
        }
        if (decision === 'lead' || decision === 'lead_to_answered') {
            const lead = await createBotInboundLead({
                phone,
                managerId,
                calledAt: String((call as any).created_at ?? endedAt),
                summary: summary || 'Клиенту нужна наша продукция.',
                clientName: facts.name ?? null,
                company: facts.company ?? null,
            });
            orderNumber = lead.number;
            managerId = lead.managerId || managerId;
        }
        if (decision === 'spam') {
            await markPhoneSpam({ key: String(p.phone_key ?? ''), phone, source: 'voicebot', reason: `Василиса: ${facts.summary || 'реклама, не клиент'}`, orderId: null, taskId: null });
        }
    } catch (e: any) {
        console.warn('[voicebot-inbound] заявка по звонку не завелась:', e?.message);
        reason = `заявка не завелась: ${e?.message ?? 'ошибка'}`;
    }

    if (decision === 'notify_specialist' && service) {
        const orderId = (call as any).order_id ? Number((call as any).order_id) : null;
        const sent = await notifySpecialist({
            taskId: input.taskId,
            service,
            phoneKey: String(p.phone_key ?? ''),
            orderId,
            question: String(facts.kind) === 'question' && Boolean(facts.summary),
            text: (order) => specialistMessage({
                service, phone: formatPhone(phone), at: String((call as any).created_at ?? endedAt), order, facts,
            }),
            now,
        });
        reason = sent.reason;
        managerId = managerId ?? sent.managerId;
    }

    await addEvent(EV_IN_RESULT, managerId, endedAt, (call as any).order_id ?? null, {
        task_id: input.taskId,
        phone_key: p.phone_key ?? null,
        outcome: input.outcome,
        decision,
        seconds: input.seconds,
        ...(await gptCost(input.gpt, 'inbound_call_voice')),
        facts,
        dialog,
        answered_by: input.answeredBy ?? null,
        order_number: orderNumber,
        reason: reason || null,
        ended_at: endedAt,
    });

    // Менеджеру — когда разговор у него не состоялся: заявка или вопрос клиента, по которому надо перезвонить.
    if (managerId && (decision === 'lead' || decision === 'notify')) {
        const what = facts.summary || facts.product || 'суть — в записи разговора';
        const head = orderNumber ? `Заявка №${orderNumber}` : 'Перезвоните клиенту';
        try {
            await sendNotification('sales.missed_call_dm', `🤖 Входящий принят Василисой: ${formatPhone(phone)}\n${head}. ${what}`, {
                managerId,
                fallbackToGroup: true,
            });
        } catch (e: any) {
            console.warn('[voicebot-inbound] сообщение менеджеру не ушло:', e?.message);
        }
    }
    return { ok: true };
}
