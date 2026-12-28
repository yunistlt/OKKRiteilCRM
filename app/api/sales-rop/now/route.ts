/**
 * «Мой день → что делать сейчас».
 *
 * GET — день менеджера: прочитан ли план, текущий заказ, очередь.
 * POST — действие по карточке: план прочитан, «Не дозвонились» (только после
 * настоящего звонка клиенту — сверяется с Телфином), «не могу сейчас»,
 * «перезвонить позже» (время — сегодня), нужен документ; в режиме проверки ещё и имитация разговора, итога, шага.
 *
 * Менеджер видит только свой день. Руководитель открывает день любого
 * менеджера (?as=<id>) — всегда в режиме проверки: его нажатия пишутся
 * отдельно и на день менеджера не влияют.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { supabase } from '@/utils/supabase';
import { addNowEvent, isEventKind, loadNow, moscowDate, resetPreview } from '@/lib/sales-rop/now';
import { BUILD_SHA } from '@/lib/stale-tab';
import { isPlanGated, PLAN_GATED } from '@/lib/training/talk';
import { callLaterTimeError, MAIL_LATER_MINUTES, missingParts, moscowMinutes, parseClock } from '@/lib/sales-rop/now-rules';

export const dynamic = 'force-dynamic';

const LEADERS = ['admin', 'rop', 'okk'];
const SIM_KINDS = ['sim_call', 'sim_note', 'sim_step', 'sim_email'];

type Who = { managerId: number; preview: boolean; leader: boolean; actor: string; now: Date };

/**
 * Менеджеры для выбора в режиме проверки: отдел продаж из настроек бота и
 * менеджеры по развитию клиентов (их план собирается отдельно, в настройки
 * отдела они не входят, а руководителю и тренажёру их день тоже нужен).
 */
async function salesManagers() {
    const [{ data: row }, { data: devUsers }] = await Promise.all([
        supabase.from('sales_rop_settings').select('value').eq('key', 'plan_manager_ids').maybeSingle(),
        supabase.from('users').select('retail_crm_manager_id').eq('role', 'client_dev').not('retail_crm_manager_id', 'is', null),
    ]);
    const ids = Array.from(new Set([
        ...String((row as any)?.value ?? '').split(',').map((x) => Number(x.trim())),
        ...((devUsers ?? []) as any[]).map((u) => Number(u.retail_crm_manager_id)),
    ].filter(Boolean)));
    if (!ids.length) return [];
    const { data } = await supabase.from('managers').select('id, first_name, last_name').in('id', ids);
    return ((data ?? []) as any[]).map((m) => ({ id: Number(m.id), name: [m.first_name, m.last_name].filter(Boolean).join(' ') }));
}

async function resolve(request: Request): Promise<Who | NextResponse> {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const url = new URL(request.url);
    const as = Number(url.searchParams.get('as') ?? 0) || null;
    const own = Number(session.user.retail_crm_manager_id ?? 0) || null;
    const leader = LEADERS.includes(String(session.user.role));

    const managerId = leader && as ? as : own;
    // as=pick — руководитель с собственным днём просит выбор менеджера (тренажёр).
    if (leader && url.searchParams.get('as') === 'pick') {
        return NextResponse.json({ needManager: true, managers: await salesManagers() });
    }
    if (!managerId) {
        if (leader) return NextResponse.json({ needManager: true, managers: await salesManagers() });
        return NextResponse.json({ error: 'К вашей учётной записи не привязан менеджер' }, { status: 400 });
    }
    if (as && !leader && as !== own) {
        return NextResponse.json({ error: 'Чужой день открывает только руководитель' }, { status: 403 });
    }

    // Проверка: руководитель смотрит чужой день, и ему можно подвинуть часы,
    // чтобы посмотреть день до обеда и после.
    const preview = leader && managerId !== own;
    let now = new Date();
    const clock = url.searchParams.get('clock');
    if (preview && clock && /^\d{1,2}:\d{2}$/.test(clock)) {
        const [h, m] = clock.split(':').map(Number);
        now = new Date(`${moscowDate(now)}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+03:00`);
    }

    return { managerId, preview, leader, actor: String(session.user.email ?? session.user.id ?? ''), now };
}

export async function GET(request: Request) {
    const who = await resolve(request);
    if (who instanceof NextResponse) return who;
    try {
        // Менеджеру развития до тренировки «Разговор» клиентов не выдаём
        // (владелец 15.12.2026). Руководитель в режиме проверки день видит.
        if (!who.preview && await isPlanGated(who.managerId)) {
            return NextResponse.json({ trainingGate: true, managers: [] });
        }
        const day = await loadNow({ managerId: who.managerId, preview: who.preview, now: who.now, actor: who.actor });
        return NextResponse.json({ ...day, build: BUILD_SHA, managers: who.leader ? await salesManagers() : [] });
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}

const Body = z.object({
    kind: z.string(),
    orderId: z.number().int().positive().optional(),
    reason: z.string().trim().max(500).optional(),
    what: z.string().trim().max(50).optional(),
    urgent: z.boolean().optional(),
    docEventId: z.number().int().positive().optional(),
    key: z.string().max(100).optional(),
    /** «Перезвонить позже»: момент звонка, ISO. Время выбирает менеджер по своим часам. */
    at: z.string().datetime({ offset: true }).optional(),
});

export async function POST(request: Request) {
    const who = await resolve(request);
    if (who instanceof NextResponse) return who;

    const parsed = Body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Неверный запрос' }, { status: 400 });
    const b = parsed.data;

    try {
        if (b.kind === 'reset') {
            if (!who.preview) return NextResponse.json({ error: 'Сброс есть только в режиме проверки' }, { status: 400 });
            await resetPreview(who.managerId, who.now);
            return NextResponse.json({ ok: true });
        }

        if (!isEventKind(b.kind) || b.kind === 'take' || b.kind === 'carry_over') return NextResponse.json({ error: 'Неизвестное действие' }, { status: 400 });
        if (!who.preview && await isPlanGated(who.managerId)) return NextResponse.json({ error: PLAN_GATED }, { status: 409 });
        if (SIM_KINDS.includes(b.kind) && !who.preview) {
            return NextResponse.json({ error: 'Имитация есть только в режиме проверки' }, { status: 400 });
        }
        if (b.kind === 'next' && !b.key) return NextResponse.json({ error: 'Не указан заказ' }, { status: 400 });
        if (b.kind === 'next') {
            /**
             * Неполное «Дальше» (2 из 3, владелец 14.12.2026): помечаем событие и
             * пишем, какого пункта не хватило, — заказ по этой метке вернётся в
             * конец дня, а разбор «Неполная отработка» покажет, где сбой.
             */
            const day = await loadNow({ managerId: who.managerId, preview: who.preview, now: who.now, peek: true });
            const card = day.current && day.current.key === b.key ? day.current : null;
            await addNowEvent({
                managerId: who.managerId,
                preview: who.preview,
                kind: 'next',
                orderId: b.orderId ?? null,
                payload: card?.partial
                    ? { key: b.key, partial: true, missing: missingParts(card.parts), block: card.block, orderNumber: card.orderNumber }
                    : { key: b.key },
                actor: who.actor,
                now: who.now,
            });
            return NextResponse.json({ ok: true });
        }
        if (b.kind === 'no_answer') {
            // Кнопка «Не дозвонились» (владелец 14.12.2026): только по карточке на
            // экране и только если звонок клиенту без разговора на самом деле был.
            // В режиме проверки звонок не нужен — это имитация.
            const day = await loadNow({ managerId: who.managerId, preview: who.preview, now: who.now, peek: true });
            const card = day.current && (b.key ? day.current.key === b.key : day.current.orderId === b.orderId) ? day.current : null;
            if (!card || card.kind !== 'call') return NextResponse.json({ error: 'Карточка на экране уже сменилась — обновите страницу' }, { status: 400 });
            if (card.ready) return NextResponse.json({ ok: true });
            if (!who.preview && !card.noAnswerGate?.allowed) {
                return NextResponse.json({ error: card.noAnswerGate?.hint ?? 'Сначала позвоните клиенту' }, { status: 400 });
            }
            await addNowEvent({
                managerId: who.managerId,
                preview: who.preview,
                kind: 'no_answer',
                // Пропущенный звонок — своя задача по номеру: недозвоном заказа он не считается.
                orderId: card.missed ? null : card.orderId,
                payload: { key: card.key },
                actor: who.actor,
                now: who.now,
            });
            return NextResponse.json({ ok: true });
        }
        if (b.kind === 'call_later' && b.key?.startsWith('mail:')) {
            // «Отвечу позже» у письма клиента: для ответа нужен расчёт или
            // документ — письмо возвращается само, задача остаётся открытой.
            const day = await loadNow({ managerId: who.managerId, preview: who.preview, now: who.now, peek: true });
            if (day.current?.key !== b.key) return NextResponse.json({ error: 'Карточка на экране уже сменилась — обновите страницу' }, { status: 400 });
            await addNowEvent({
                managerId: who.managerId,
                preview: who.preview,
                kind: 'call_later',
                orderId: null,
                payload: { key: b.key, at: new Date(who.now.getTime() + MAIL_LATER_MINUTES * 60e3).toISOString() },
                actor: who.actor,
                now: who.now,
            });
            return NextResponse.json({ ok: true });
        }
        if (b.kind !== 'plan_read' && !b.orderId) return NextResponse.json({ error: 'Не указан заказ' }, { status: 400 });
        if (b.kind === 'cant_now' && !b.reason) return NextResponse.json({ error: 'Напишите причину' }, { status: 400 });
        if (b.kind === 'doc_needed' && !b.what) return NextResponse.json({ error: 'Какой документ?' }, { status: 400 });
        if (b.kind === 'call_later') {
            const at = b.at ? new Date(b.at) : null;
            if (!at || !Number.isFinite(at.getTime())) return NextResponse.json({ error: 'Выберите время звонка' }, { status: 400 });
            if (moscowDate(at) !== moscowDate(who.now)) {
                return NextResponse.json({ error: 'Перезвонить позже можно сегодня. На другой день поставьте дату следующего контакта' }, { status: 400 });
            }
            // Только после попыток дозвониться по всем номерам клиента и только
            // в рабочее время — наше и клиента (владелец 11.12.2026).
            const day = await loadNow({ managerId: who.managerId, preview: who.preview, now: who.now, peek: true });
            const card = [day.current, ...day.queue].find((c) => c && c.orderId === b.orderId && c.kind === 'call' && !c.mail);
            if (card?.callLater && !card.callLater.allowed) {
                return NextResponse.json({ error: card.callLater.hint ?? 'Сначала позвоните клиенту' }, { status: 400 });
            }
            const timeError = callLaterTimeError(
                moscowMinutes(at),
                moscowMinutes(who.now),
                card?.callLater
                    ? { from: parseClock(card.callLater.from), to: parseClock(card.callLater.to) }
                    : { from: 0, to: 24 * 60 },
            );
            if (timeError) return NextResponse.json({ error: timeError }, { status: 400 });
        }

        await addNowEvent({
            managerId: who.managerId,
            preview: who.preview,
            kind: b.kind,
            orderId: b.orderId ?? null,
            payload: {
                ...(b.reason ? { reason: b.reason } : {}),
                ...(b.what ? { what: b.what } : {}),
                ...(b.urgent !== undefined ? { urgent: b.urgent } : {}),
                ...(b.docEventId ? { docEventId: b.docEventId } : {}),
                ...(b.key ? { key: b.key } : {}),
                ...(b.kind === 'call_later' && b.at ? { at: new Date(b.at).toISOString() } : {}),
            },
            actor: who.actor,
            now: who.now,
        });
        return NextResponse.json({ ok: true });
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}
