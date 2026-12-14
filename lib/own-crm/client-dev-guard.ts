/**
 * Менеджеру по развитию клиентов отдают клиентов, а не заказы (владелец
 * 13.12.2026): в чужих заказах он ничего не правит и не пишет — ни полей, ни
 * задач, ни файлов, ни писем, ни оплат. Итог разговора — в карточке клиента.
 * Свой заказ (заведённый под потребность клиента до передачи в работу) — может.
 *
 * Правки полей защищает editOrder; здесь — остальные пишущие маршруты заказа.
 */
import { NextResponse } from 'next/server';
import { supabase } from '@/utils/supabase';
import { isClientDevRole } from '@/lib/sales-roles';

export const CLIENT_DEV_FOREIGN_ORDER = 'Менеджер по развитию правит только заказ, который завёл сам. Итог разговора — в карточке клиента';

type SessionLike = { user?: { role?: unknown; retail_crm_manager_id?: unknown } | null } | null | undefined;

/** Ответ 403, если менеджер развития пишет в чужой заказ; иначе null. */
export async function clientDevForeignOrder(session: SessionLike, orderKey: unknown): Promise<NextResponse | null> {
    if (!isClientDevRole(session?.user?.role)) return null;
    const me = Number(session?.user?.retail_crm_manager_id);
    const key = Number(orderKey);
    if (!me || !Number.isFinite(key) || key <= 0) {
        return NextResponse.json({ error: CLIENT_DEV_FOREIGN_ORDER }, { status: 403 });
    }
    const { data } = await supabase
        .from('orders')
        .select('manager_id')
        .or(`order_id.eq.${key},id.eq.${key}`)
        .limit(1)
        .maybeSingle();
    if (data && Number((data as any).manager_id) === me) return null;
    return NextResponse.json({ error: CLIENT_DEV_FOREIGN_ORDER }, { status: 403 });
}

export const CLIENT_DEV_NO_MAIL = 'Менеджер по развитию работает звонками: писем клиентам он не пишет';

/**
 * Писем менеджер по развитию не пишет совсем — только звонит (владелец
 * 13.12.2026). Ответ 403 для любой отправки письма; другим ролям — null.
 */
export function clientDevNoMail(session: SessionLike): NextResponse | null {
    return isClientDevRole(session?.user?.role)
        ? NextResponse.json({ error: CLIENT_DEV_NO_MAIL }, { status: 403 })
        : null;
}

export const CLIENT_DEV_NO_LEADS = 'Менеджеру по развитию новые заявки не передаются: счёт и КП по заявкам Ловца лидов готовят менеджеры ОП';

/**
 * Счета и КП Ловца лидов — это работа с новыми заявками и чужими заказами:
 * менеджеру по развитию их не создать и не отправить (владелец 13.12.2026,
 * 14.12.2026). Ответ 403 для client_dev; другим ролям — null.
 */
export function clientDevNoLeads(session: SessionLike): NextResponse | null {
    return isClientDevRole(session?.user?.role)
        ? NextResponse.json({ error: CLIENT_DEV_NO_LEADS }, { status: 403 })
        : null;
}
