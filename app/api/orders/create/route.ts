/**
 * Создание заказа менеджером.
 *
 * Менеджер по развитию клиентов заводит заказ только из карточки клиента и
 * присылает только потребность (владелец 15.12.2026): остальное — клиента,
 * контакты, менеджера, статус — ставит createDevOrder. Что бы ни пришло в
 * других полях, для него оно не учитывается.
 *
 * GET ?client= — что подставится в такой заказ (форма показывает до создания).
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { createManagerOrder, validateNewOrder } from '@/lib/own-crm/create-order';
import { createDevOrder, devOrderDraft } from '@/lib/own-crm/dev-handoff';
import { isClientDevRole } from '@/lib/sales-roles';

export const dynamic = 'force-dynamic';

const FROM_CLIENT_CARD = 'Новый заказ заводится из карточки клиента — кнопка «+ Новый заказ»';

const itemSchema = z.object({
    name: z.string().trim().min(1),
    quantity: z.coerce.number().positive(),
    price: z.coerce.number().min(0),
    article: z.string().trim().optional().nullable(),
    xmlId: z.string().trim().optional().nullable(),
});

const bodySchema = z.object({
    customerId: z.coerce.number().int().positive().optional().nullable(),
    contactName: z.string().trim().max(200).optional().nullable(),
    companyName: z.string().trim().max(300).optional().nullable(),
    inn: z.string().trim().max(20).optional().nullable(),
    phone: z.string().trim().max(50).optional().nullable(),
    email: z.string().trim().max(200).optional().nullable(),
    items: z.array(itemSchema),
    managerId: z.coerce.number().int().positive().optional().nullable(),
    customerComment: z.string().trim().max(5000).optional().nullable(),
    managerComment: z.string().trim().max(5000).optional().nullable(),
    /** Код нашего юрлица-продавца (магазина) из справочника витрин. */
    site: z.string().trim().max(100).optional().nullable(),
});

export async function GET(request: Request) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    const devId = Number(session.user.retail_crm_manager_id);
    const clientId = Number(new URL(request.url).searchParams.get('client'));
    if (!isClientDevRole(session.user.role) || !devId) return NextResponse.json({ error: 'Только для менеджера по развитию клиентов' }, { status: 403 });
    if (!(clientId > 0)) return NextResponse.json({ error: FROM_CLIENT_CARD }, { status: 400 });
    const draft = await devOrderDraft(clientId, devId);
    return draft
        ? NextResponse.json({ draft })
        : NextResponse.json({ error: 'Карточка клиента не найдена' }, { status: 404 });
}

export async function POST(request: Request) {
    const session = await getSession();
    if (!session?.user) {
        return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    }

    let payload: unknown;
    try {
        payload = await request.json();
    } catch {
        return NextResponse.json({ error: 'Не удалось прочитать данные формы' }, { status: 400 });
    }

    const parsed = bodySchema.safeParse(payload);
    if (!parsed.success) {
        return NextResponse.json({ error: 'Заказ заполнен не полностью', details: parsed.error.issues }, { status: 400 });
    }

    if (isClientDevRole(session.user.role)) {
        if (!parsed.data.customerId) return NextResponse.json({ error: FROM_CLIENT_CARD }, { status: 400 });
        const r = await createDevOrder({
            clientId: parsed.data.customerId,
            need: parsed.data.customerComment ?? '',
            actor: {
                managerId: Number(session.user.retail_crm_manager_id) || null,
                name: [session.user.first_name, session.user.last_name].filter(Boolean).join(' ') || session.user.username || null,
                role: session.user.role ?? null,
            },
        });
        return r.ok
            ? NextResponse.json({ ok: true, id: r.id, number: r.number, manager: r.toManagerName, warning: r.warning })
            : NextResponse.json({ error: r.reason }, { status: 409 });
    }

    // Менеджер по умолчанию — тот, кто создаёт заказ.
    const order = {
        ...parsed.data,
        managerId: parsed.data.managerId ?? session.user.retail_crm_manager_id ?? null,
    };

    const problems = validateNewOrder(order as any);
    if (problems.length) {
        return NextResponse.json({ error: problems.join('; ') }, { status: 400 });
    }

    try {
        const created = await createManagerOrder(order as any);
        return NextResponse.json({ ok: true, ...created });
    } catch (error: any) {
        return NextResponse.json({ error: String(error?.message || error) }, { status: 502 });
    }
}
