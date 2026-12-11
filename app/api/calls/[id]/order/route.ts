/**
 * Заказ звонка: подсказать варианты и записать выбор менеджера.
 *
 * Решение владельца 05.10.2026: входящий звонок тоже должен знать свой заказ, а
 * угадывать мы перестали. Автомат привязывает только очевидное — клиент опознан
 * и у него ровно один открытый заказ; во всех остальных случаях заказ называет
 * человек, и делает это отсюда.
 *
 * GET  — кто звонит, к чему звонок уже привязан и из чего выбирать.
 * POST — записать выбранный заказ (способ `manual`).
 */
import { NextResponse } from 'next/server';
import { statusNamesByCode } from '@/lib/own-crm/status-code';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { supabase } from '@/utils/supabase';
import {
    bindCallToOrder,
    chooseOrderForCall,
    clientPhoneOfCall,
    existingBinding,
    ordersByPhone,
    pendingOrderChoice,
} from '@/lib/call-binding';

export const dynamic = 'force-dynamic';

const BodySchema = z.object({
    orderId: z.coerce.number().int().positive(),
});

type LoadedCall = {
    telphin_call_id: string;
    direction: string | null;
    from_number: string | null;
    to_number: string | null;
    from_number_normalized?: string | null;
    to_number_normalized?: string | null;
    started_at: string | null;
    /** Разговор ещё идёт: в `raw_telphin_calls` звонка пока нет. */
    live: boolean;
};

/**
 * Звонок по идентификатору Телфина.
 *
 * Окно звонка висит, пока идёт разговор, а в `raw_telphin_calls` звонок
 * попадает только после него. Раньше искали только там — и во время разговора
 * получали «Звонок не найден» (жалоба 11.12.2026). Теперь идущий звонок берём из
 * `active_calls`.
 */
async function loadCall(id: string): Promise<LoadedCall | null> {
    const key = decodeURIComponent(id);
    const { data } = await supabase
        .from('raw_telphin_calls')
        .select('telphin_call_id, direction, from_number, to_number, from_number_normalized, to_number_normalized, started_at')
        .ilike('telphin_call_id', key)
        .limit(1);
    const done = ((data ?? []) as any[])[0];
    if (done) return { ...done, live: false };

    const { data: active } = await supabase
        .from('active_calls')
        .select('telphin_call_id, direction, from_number, to_number, started_at')
        .eq('telphin_call_id', key.toUpperCase())
        .maybeSingle();
    if (!active) return null;
    return { ...(active as any), live: true };
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const { id } = await params;
    const call = await loadCall(id);
    if (!call) return NextResponse.json({ error: 'Звонок не найден' }, { status: 404 });

    const phone = clientPhoneOfCall(call);
    const [bound, candidates] = await Promise.all([
        call.live
            ? pendingOrderChoice(call.telphin_call_id).then((c) => (c ? { orderId: c.orderId, method: 'manual' } : null))
            : existingBinding(call.telphin_call_id),
        phone ? ordersByPhone(phone, 20) : Promise.resolve([]),
    ]);

    // Названия статусов — человеку, а не коды.
    const codes = Array.from(new Set(candidates.map((c) => c.status).filter(Boolean) as string[]));
    const names = await statusNamesByCode(codes);

    return NextResponse.json({
        callId: call.telphin_call_id,
        phone: call.from_number,
        direction: call.direction,
        startedAt: call.started_at,
        boundOrderId: bound?.orderId ?? null,
        boundMethod: bound?.method ?? null,
        orders: candidates.map((c) => ({
            orderId: c.orderId,
            number: c.number,
            status: c.status ? (names.get(c.status) ?? c.status) : null,
            createdAt: c.createdAt,
        })),
    });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const { id } = await params;

    let body: z.infer<typeof BodySchema>;
    try {
        body = BodySchema.parse(await req.json());
    } catch (e: any) {
        return NextResponse.json({ error: 'Не передан номер заказа', details: e?.errors ?? String(e) }, { status: 400 });
    }

    const call = await loadCall(id);
    if (!call) return NextResponse.json({ error: 'Звонок не найден' }, { status: 404 });

    const { data: order } = await supabase
        .from('orders')
        .select('id, number')
        .eq('id', body.orderId)
        .maybeSingle();
    if (!order) return NextResponse.json({ error: 'Такого заказа нет' }, { status: 404 });

    const who = [session.user.first_name, session.user.last_name].filter(Boolean).join(' ')
        || session.user.email
        || session.user.role;

    const orderId = Number((order as any).id);
    const orderNumber = (order as any).number ?? null;

    try {
        if (call.live) {
            // Разговор идёт: привязку записать ещё некуда, кладём выбор — его
            // перенесёт разбор звонка, когда звонок придёт в базу.
            await chooseOrderForCall({ callId: call.telphin_call_id, orderId, by: who });
            // Окно у всех, кто видит этот звонок, сразу показывает номер.
            await supabase
                .from('active_calls')
                .update({ order_id: orderId, order_number: orderNumber, updated_at: new Date().toISOString() })
                .eq('telphin_call_id', call.telphin_call_id);
        } else {
            await bindCallToOrder({
                callId: call.telphin_call_id,
                orderId,
                method: 'manual',
                reason: 'Заказ указан менеджером',
                by: who,
            });
        }
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Не удалось привязать звонок' }, { status: 500 });
    }

    return NextResponse.json({ ok: true, orderId, orderNumber, pending: call.live });
}
