import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { supabase } from '@/utils/supabase';
import { resolveOrderRef } from '@/lib/own-crm/order-ref';
import { PRODUCTION_STATUS } from '@/lib/payments/production';
import { queueOrderForProduction } from '@/lib/own-crm/tseh-outbox';
import { productionFilesMissing } from '@/lib/own-crm/production-files-reminder';
import { INN_GATE_MESSAGE, INN_PURCHASE_NOTE, INN_REQUIRED_STATUSES, ensureInnTask, orderInn, INN_CARD_MESSAGE } from '@/lib/own-crm/inn-gate';
import { appendOrderNote, editOrder } from '@/lib/own-crm/edit-order';
import { getResolvedConfig } from '@/lib/salary/config';
import { writeOwnHistory } from '@/lib/own-crm/history-write';
import { findStatus, statusCodeOf, statusMatches } from '@/lib/own-crm/status-code';
import { queueStatusClientLetter } from '@/lib/own-crm/status-client-letter';
import { historyActor } from '@/lib/own-crm/history-actor';

export const dynamic = 'force-dynamic';

const BodySchema = z.object({
    status: z.string().min(1).max(120),
    /**
     * Причина перевода словами. Спрашиваем у статусов с галочкой
     * «Спрашивать причину словами» в их карточке (решение владельца
     * 05.10.2026) — как всплывающее окно в RetailCRM.
     */
    reason: z.string().trim().max(5000).optional().nullable(),
});

/** Сколько знаков считаем причиной. Одно слово разбору не помогает. */
const MIN_REASON = 10;

/**
 * Смена статуса заказа из карточки.
 *
 * Статусы ведём ТОЛЬКО у себя (решение владельца 09.10.2026). Правила переходов
 * живут в своих таблицах (crm_statuses / crm_status_transitions), связь с
 * RetailCRM — через external_code, но сама смена сохраняется в нашей базе: и у
 * своих заказов, и у приехавших из RetailCRM. Раньше по чужому заказу кнопка
 * отвечала отказом, пока выключен рубильник исходящих записей, — 7 396 старых
 * заказов нельзя было двигать вообще.
 */
/**
 * Заказ по тому, что пришло в адресе: это может быть и номер RetailCRM, и наш
 * номер с буквой («1025А»). Карточка зовёт этот маршрут номером заказа, а не
 * внутренним идентификатором — у своих заказов они разные, и смена статуса
 * отвечала «order_not_found» (поймано 02.10.2026).
 */
async function findOrder(id: string, columns: string) {
    // Номер или идентификатор разбирает одно место на весь проект: порядок
    // «сначала номер» важен, у своих заказов номер тоже число.
    const ref = await resolveOrderRef(id);
    if (!ref) return null;

    const { data } = await supabase.from('orders').select(columns).eq('id', ref.id).maybeSingle();
    return (data as any) ?? null;
}

/**
 * Сохранить причину перевода.
 *
 * Причина нужна разбору, а не галочке: пишем её в историю заказа (там её видно
 * рядом со сменой статуса) и, когда статус нерабочий — то есть заказ выбывает,
 * — в поле «Причина отмены (словами, подробно)», откуда её берёт анализ отмен.
 */
async function saveStatusReason(
    orderRowId: number,
    crmOrderId: number,
    actorId: number | null,
    status: { name?: string | null; is_working?: boolean | null },
    reason: string,
): Promise<void> {
    if (!reason) return;

    await writeOwnHistory(crmOrderId, [{ field: 'status_reason', newValue: reason }], actorId);

    if (status.is_working === false) {
        await supabase.from('orders').update({ prichina_otmeny_text: reason }).eq('id', orderRowId);
    }
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

    const { id } = await params;

    const order = await findOrder(id, 'status, is_own');
    if (!order) return NextResponse.json({ error: 'order_not_found' }, { status: 404 });

    const [{ data: statuses }, { data: groups }, { data: transitions }] = await Promise.all([
        supabase.from('crm_statuses').select('id, name, color, group_id, code, external_code, ordering, requires_reason, is_working').eq('active', true),
        supabase.from('crm_status_groups').select('id, name, color, ordering, icon'),
        supabase.from('crm_status_transitions').select('from_status_id, to_status_id'),
    ]);

    const list = (statuses || []) as any[];
    const current = findStatus(list, order.status);

    // Переходы не настроены — не выдумываем разрешения и честно говорим об этом.
    const allTransitions = (transitions || []) as any[];
    const allowedIds = current
        ? new Set(allTransitions.filter((t) => t.from_status_id === current.id).map((t) => t.to_status_id))
        : new Set<string>();

    const groupById = new Map(((groups || []) as any[]).map((g) => [g.id, g]));

    // Показываем весь каталог статусов, как в RetailCRM: человек видит, куда
    // заказ вообще может пойти. Перейти можно только в разрешённые матрицей —
    // у остальных стоит allowed: false (требование владельца 01.10.2026).
    const options = list
        .filter((s) => statusCodeOf(s))
        .map((s) => ({
            // Код свой: от RetailCRM отвязались, external_code — только след старой связи.
            code: statusCodeOf(s) as string,
            name: s.name as string,
            // Цвет статуса — это цвет его группы (решение владельца 01.10.2026):
            // на уровне статуса цвет не назначается.
            color: (groupById.get(s.group_id)?.color || null) as string | null,
            groupName: (groupById.get(s.group_id)?.name ?? 'Без группы') as string,
            groupColor: (groupById.get(s.group_id)?.color ?? null) as string | null,
            groupIcon: (groupById.get(s.group_id)?.icon ?? null) as string | null,
            groupOrdering: (groupById.get(s.group_id)?.ordering ?? 999) as number,
            ordering: s.ordering as number,
            allowed: allowedIds.has(s.id),
            // Карточка спросит причину окном, прежде чем звать POST.
            requiresReason: Boolean(s.requires_reason),
            current: statusMatches(s, order.status),
        }))
        .sort((a, b) => a.groupOrdering - b.groupOrdering || a.ordering - b.ordering || a.name.localeCompare(b.name));

    // Статус ведём у себя: менять его можно всегда, у любого заказа.
    const writeEnabled = true;

    return NextResponse.json({
        ok: true,
        writeEnabled,
        currentCode: order.status,
        currentName: current?.name ?? null,
        // Статуса нет в нашем справочнике либо для него не заведено ни одного перехода.
        known: Boolean(current),
        transitionsConfigured: allTransitions.length > 0,
        options,
    });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

    const { id } = await params;

    let body: z.infer<typeof BodySchema>;
    try {
        body = BodySchema.parse(await req.json());
    } catch (e: any) {
        return NextResponse.json({ error: 'invalid_body', details: e?.errors ?? String(e) }, { status: 400 });
    }

    const order = await findOrder(id, 'id, order_id, number, status, site, is_own');
    if (!order) return NextResponse.json({ error: 'order_not_found' }, { status: 404 });
    if (order.status === body.status) return NextResponse.json({ ok: true, unchanged: true });

    // Проверяем переход на сервере: интерфейс мог отстать от настроек.
    const [{ data: statuses }, { data: transitions }] = await Promise.all([
        supabase.from('crm_statuses').select('id, name, code, external_code, requires_reason, is_working').eq('active', true),
        supabase.from('crm_status_transitions').select('from_status_id, to_status_id'),
    ]);

    const list = (statuses || []) as any[];
    const from = findStatus(list, order.status);
    const to = findStatus(list, body.status);

    if (!from || !to) {
        return NextResponse.json({ error: 'status_not_mapped' }, { status: 400 });
    }

    const allowed = ((transitions || []) as any[]).some((t) => t.from_status_id === from.id && t.to_status_id === to.id);
    if (!allowed) {
        return NextResponse.json({ error: 'transition_not_allowed' }, { status: 409 });
    }

    /**
     * Причина перевода словами.
     *
     * Запрет настраивается галочкой в карточке статуса, а не списком в коде:
     * сегодня это «Согласование отмены», завтра другой статус. Проверяем на
     * сервере — интерфейс мог отстать от настроек.
     */
    const reason = String(body.reason ?? '').trim();
    if ((to as any).requires_reason && reason.length < MIN_REASON) {
        return NextResponse.json(
            {
                error: 'reason_required',
                message: `Чтобы перевести заказ в «${(to as any).name}», напишите причину словами — коротко не считается.`,
            },
            { status: 409 },
        );
    }

    /**
     * До договора и счёта у клиента должен быть ИНН.
     *
     * Решение владельца 04.10.2026: требование переносим на тот момент, когда
     * менеджер ещё разговаривает с клиентом. Иначе заказ застревает на входе в
     * производство — когда работа уже считается сделанной. Переход запрещаем и
     * ставим задачу уточнить ИНН, чтобы требование не превратилось в тупик.
     */
    if ((INN_REQUIRED_STATUSES as readonly string[]).includes(body.status)) {
        const inn = await orderInn(Number((order as any).order_id ?? id));
        if (!inn) {
            const taskAdded = await ensureInnTask(String((order as any).number ?? id));
            return NextResponse.json(
                {
                    error: 'inn_required',
                    message: taskAdded ? `${INN_GATE_MESSAGE} Задача добавлена в список по заказу.` : INN_GATE_MESSAGE,
                },
                { status: 409 },
            );
        }
    }

    // Пишем у себя — через editOrder, а не прямым update: он же пишет историю
    // заказа («Статус заказа: Новый → В просчёте») и, если рубильник исходящих
    // записей включён, зеркалит статус в RetailCRM.
    const result = await editOrder(Number((order as any).id), {
        statusCode: body.status,
        ...historyActor(session.user),
    });
    if (!result.ok) {
        // Карточка клиента без ИНН — объясняем тем же текстом, что и при сохранении.
        if (result.reason === INN_CARD_MESSAGE) {
            return NextResponse.json({ error: 'inn_required', message: result.reason }, { status: 409 });
        }
        return NextResponse.json({ error: 'update_failed', details: result.reason }, { status: 409 });
    }

    await saveStatusReason(
        Number((order as any).id),
        Number((order as any).order_id ?? (order as any).id),
        Number(session.user.retail_crm_manager_id) || null,
        to as any,
        reason,
    );

    /**
     * Заказ стал покупкой, а ИНН нет — говорим об этом в комментарии заказа.
     *
     * ЗАКОН владельца 28.10.2026: ИНН обязателен для опознания повторной
     * покупки. Переход не запрещаем — завод работу не останавливаем, — но
     * пометка и задача остаются у менеджера, иначе клиент тихо считается
     * новым (доработка №55, заказ 54744 ООО «ВологдаСкан»).
     *
     * Что считать покупкой — тот же список, что у зарплаты (salary_config).
     */
    try {
        const { deal_statuses: dealStatuses } = await getResolvedConfig();
        if (dealStatuses.includes(body.status) && !(await orderInn(Number((order as any).order_id ?? id)))) {
            await appendOrderNote(Number((order as any).id), INN_PURCHASE_NOTE, 'Система');
            await ensureInnTask(String((order as any).number ?? id));
        }
    } catch (err) {
        // Пометка не встала — статус из-за этого не отменяем: заказ важнее.
        console.error('[status] пометка про ИНН не записалась:', err);
    }

    /**
     * Письмо клиенту о смене статуса — если у статуса назначен шаблон.
     *
     * Доработка №94: в RetailCRM письмо «оплата поступила, передали в
     * производство» слал триггер. Какой статус и каким шаблоном пишет клиенту
     * — настройка статуса, а не список в коде.
     */
    const letter = await queueStatusClientLetter(Number((order as any).id), body.status);

    // Руками поставили «Передано в производство» — заказ так же встаёт в
    // очередь на отправку в ЦехУспех.
    let productionNote: string | null = null;
    let productionFilesNeeded = false;
    if (body.status === PRODUCTION_STATUS) {
        const queued = await queueOrderForProduction(Number((order as any).order_id ?? (order as any).id));
        // Статус менять не мешаем, но причину говорим сразу: иначе менеджер
        // узнает об отказе только когда ЦехУспех вернёт ошибку.
        if (!queued.queued) productionNote = queued.reason;
        // Заказ ушёл, но часть позиций производство не опознает — об этом тоже говорим.
        else if (queued.warning) productionNote = queued.warning;

        // Ушёл в цех без единого файла — карточка сразу попросит приложить
        // ТЗ и чертежи (доработка №85).
        if (queued.queued) {
            productionFilesNeeded = await productionFilesMissing(String((order as any).number ?? '')).catch(() => false);
        }
    }

    return NextResponse.json({
        ok: true,
        status: body.status,
        own: Boolean((order as any).is_own),
        productionNote,
        productionFilesMissing: productionFilesNeeded,
        // Карточке есть что сказать менеджеру: письмо клиенту ушло в очередь.
        clientLetterTo: letter.queued ? letter.to : null,
    });
}
