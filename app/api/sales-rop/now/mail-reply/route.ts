/**
 * Письмо клиента и готовый ответ для задачи «письмо без ответа» в «Моём дне».
 * Только чтение и подготовка: отправляет менеджер кнопкой через
 * /api/orders/send-email.
 */
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { buildMailReply } from '@/lib/sales-rop/mail-reply';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: Request) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const order = new URL(request.url).searchParams.get('order')?.trim() ?? '';
    if (!/^[0-9A-Za-zА-Яа-я-]{1,30}$/.test(order)) {
        return NextResponse.json({ error: 'Не указан заказ' }, { status: 400 });
    }

    const reply = await buildMailReply(order, session.user.retail_crm_manager_id ?? null);
    return NextResponse.json({ reply });
}
