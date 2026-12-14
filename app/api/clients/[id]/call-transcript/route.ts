/**
 * Расшифровка разговора из карточки клиента (Андрей 14.12.2026).
 *
 * Текст берётся по кнопке, а не вместе с карточкой: тридцать расшифровок на
 * каждое открытие карточки — лишний вес, а читают их редко.
 *
 * Отдаём только звонок этого клиента — тот, что карточка сама показывает в
 * блоке «Звонки». Чужой разговор по подставленному id не прочитать.
 */
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { supabase } from '@/utils/supabase';
import { clientCalls } from '@/lib/own-crm/client-activity';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: { params: { id: string } }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const callId = new URL(request.url).searchParams.get('call')?.trim() || '';
    if (!callId) return NextResponse.json({ error: 'Не указан звонок' }, { status: 400 });

    const calls = await clientCalls(String(params.id)).catch(() => []);
    if (!calls.some((call) => call.callId === callId)) {
        return NextResponse.json({ error: 'У этого клиента такого звонка нет' }, { status: 404 });
    }

    const { data, error } = await supabase
        .from('raw_telphin_calls')
        .select('transcript')
        .eq('telphin_call_id', callId)
        .not('transcript', 'is', null)
        .limit(1)
        .maybeSingle();

    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    return NextResponse.json({ transcript: (data as any)?.transcript || null });
}
