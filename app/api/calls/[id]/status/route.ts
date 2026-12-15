/**
 * Чем кончился набор: дошли до клиента или не ответил телефон самого менеджера.
 *
 * Спрашивает карточка клиента после «Позвонить» — раз в 15 секунд и не дольше
 * двух минут. Телфин отдаёт звонок через 4–13 секунд после отбоя, поэтому, если
 * итога в базе ещё нет, забираем звонки сейчас (`syncNow` — не чаще раза в 15
 * секунд на всю систему).
 */
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { supabase } from '@/utils/supabase';
import { syncNow } from '@/lib/calls/fresh-calls';
import { ownPhoneFailure, ownPhoneText } from '@/lib/calls/own-phone';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function load(id: string) {
    const { data } = await supabase
        .from('raw_telphin_calls')
        .select('raw_payload, manager_extension')
        .in('telphin_call_id', [id.toUpperCase(), id.toLowerCase()]);
    return ((data ?? []) as any[]).find((row) => Array.isArray(row.raw_payload?.cdr)) ?? null;
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const { id } = await params;
    if (!/^[0-9a-f]{32}$/i.test(id)) return NextResponse.json({ error: 'Звонок не найден' }, { status: 400 });

    let call = await load(id);
    if (!call && (await syncNow().catch(() => false))) call = await load(id);
    if (!call) return NextResponse.json({ state: 'waiting' });

    const reason = ownPhoneFailure(call.raw_payload);
    return NextResponse.json(reason
        ? { state: 'own_phone', message: ownPhoneText(reason, call.manager_extension) }
        : { state: 'reached' });
}
