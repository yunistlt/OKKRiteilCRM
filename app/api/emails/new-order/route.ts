/**
 * «Создать новый заказ» из окна письма.
 *
 * Клиент пишет в ветке старого заказа, а просит новый. Заказ заводится тому же
 * клиенту той же дверью, что и форма нового заказа, письмо переезжает в него
 * (lib/own-crm/order-from-email.ts).
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { clientDevNoMail } from '@/lib/own-crm/client-dev-guard';
import { createOrderFromEmail, OrderFromEmailError } from '@/lib/own-crm/order-from-email';

export const dynamic = 'force-dynamic';

const BodySchema = z.object({ emailId: z.string().trim().min(1).max(64) });

export async function POST(req: Request) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    // Менеджер по развитию заводит заказ только из карточки клиента.
    { const deny = clientDevNoMail(session); if (deny) return deny; }

    const parsed = BodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Не указано письмо' }, { status: 400 });

    const who = session.user.email || session.user.username || session.user.role;
    try {
        const result = await createOrderFromEmail(parsed.data.emailId, String(who));
        return NextResponse.json({
            ok: true,
            number: result.number,
            message: result.previousNumber
                ? `Заведён заказ №${result.number}, письмо перенесено в него из заказа №${result.previousNumber}.`
                : `Заведён заказ №${result.number}, письмо перенесено в него.`,
        });
    } catch (error: any) {
        const status = error instanceof OrderFromEmailError ? error.status : 500;
        return NextResponse.json({ error: String(error?.message || error) }, { status });
    }
}
