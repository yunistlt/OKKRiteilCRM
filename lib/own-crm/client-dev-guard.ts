/**
 * Менеджер по развитию работает с клиентом, а не с заказом (владелец
 * 13.12.2026, 15.12.2026): заказ для него — только просмотр, и чужой, и
 * заведённый им. Звонок, итог разговора и новый заказ — в карточке клиента.
 *
 * Правки полей защищает editOrder; здесь — остальные пишущие маршруты заказа и
 * звонок.
 */
import { NextResponse } from 'next/server';
import { isClientDevRole } from '@/lib/sales-roles';

export const CLIENT_DEV_ORDER_READ_ONLY = 'Заказ для менеджера по развитию — только просмотр. Итог разговора и новый заказ — в карточке клиента';

type SessionLike = { user?: { role?: unknown; retail_crm_manager_id?: unknown } | null } | null | undefined;

/** Ответ 403 на любую запись менеджера развития в заказ; другим ролям — null. */
export function clientDevOrderReadOnly(session: SessionLike): NextResponse | null {
    return isClientDevRole(session?.user?.role)
        ? NextResponse.json({ error: CLIENT_DEV_ORDER_READ_ONLY }, { status: 403 })
        : null;
}

export const CLIENT_DEV_CALL = 'Менеджер по развитию звонит только из карточки клиента — кнопка «Позвонить» там';

/** Звонок менеджера развития — только с указанным клиентом и без заказа. */
export function clientDevCallOnlyFromClient(
    session: SessionLike,
    call: { orderId?: unknown; clientId?: unknown },
): NextResponse | null {
    if (!isClientDevRole(session?.user?.role)) return null;
    if (Number(call.clientId) > 0 && !call.orderId) return null;
    return NextResponse.json({ error: CLIENT_DEV_CALL }, { status: 403 });
}

export const CLIENT_DEV_NO_MAIL = 'Менеджер по развитию только звонит. Нужно письмо — оставьте заявку в карточке клиента, его отправит ИИ ОКК';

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
