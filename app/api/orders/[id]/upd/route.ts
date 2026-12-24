import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { loadOrderUpd } from '@/lib/own-crm/tseh-upd';

export const dynamic = 'force-dynamic';

/** УПД заказа в Диадоке: какие отправлены и подписал ли их клиент. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const { id } = await params;
    return NextResponse.json({ documents: await loadOrderUpd(String(id)) });
}
