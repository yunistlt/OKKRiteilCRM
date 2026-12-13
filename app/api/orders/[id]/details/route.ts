// @ts-nocheck
import { NextResponse } from 'next/server';
import { findStatus, statusKeysOf, loadStatusPalette } from '@/lib/own-crm/status-code';
import { supabase } from '@/utils/supabase';
import { formatEventValue, MAIL_FEED_FIELD_PATTERNS } from '@/lib/order-events';
import { buildFieldLabelResolver } from '@/lib/order-field-labels';
import { loadOrderCalls } from '@/lib/own-crm/order-calls';
import { resolveOrderRef } from '@/lib/own-crm/order-ref';
import { loadOrderMail } from '@/lib/own-crm/order-mail';
import { clientCardIdForOrder } from '@/lib/own-crm/clients';
import { isCurrentInsight } from '@/lib/insight-source';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;

    if (!id) {
        return NextResponse.json({ error: 'Order ID required' }, { status: 400 });
    }

    try {
        // 1. Fetch Order Details (Basic info)
        // Номер или идентификатор — разбирает одно место на весь проект.
        const ref = await resolveOrderRef(id);
        if (!ref) {
            return NextResponse.json({ error: 'Заказ не найден' }, { status: 404 });
        }

        const { data: order, error: orderError } = await supabase
            .from('orders')
            .select(`
                *,
                managers ( first_name, last_name, email )
            `)
            .eq('id', ref.id)
            .single();

        if (orderError) throw orderError;

        /**
         * Всё остальное зависит только от самого заказа и друг от друга не
         * зависит — берём разом. По очереди эти ~15 запросов складывались в
         * ~1 с на каждое открытие карточки (замер на проде 10.12.2026).
         */
        const customerId = (order as any).raw_payload?.customer?.id ?? (order as any).customer?.id ?? null;
        const [
            calls,
            { data: events },
            fieldLabel,
            mail,
            { data: ropTasks },
            clientInfo,
            historyInfo,
            [{ data: ownStatusRows }, { data: ownGroupRows }],
            { data: priority },
            { data: metrics },
            statusPaletteMap,
        ] = await Promise.all([
            // 2. Звонки заказа — все разговоры, о которых знаем: см. lib/own-crm/order-calls.ts.
            loadOrderCalls({
                orderNumber: String(order.number ?? order.order_id),
                orderRowId: Number(order.id),
            }),
            // 3. Коммуникации (письма, сообщения, комментарии) — из истории заказа
            //    (order_history_log; raw_order_events заморожена, см. lib/order-events.ts)
            supabase
                .from('order_history_log')
                .select('field, old_value, new_value, occurred_at')
                .eq('retailcrm_order_id', order.order_id)
                .or(MAIL_FEED_FIELD_PATTERNS.map((p) => `field.ilike.${p}`).join(','))
                .order('occurred_at', { ascending: false })
                .limit(10),
            // Лента «Письма и сообщения»: настоящая переписка из своих таблиц
            // (входящие Катерины и письма, отправленные из карточки) плюс
            // email-события истории RetailCRM. Комментарии менеджера сюда не
            // попадают — у них своё поле (замечания Евгении 02.10.2026).
            buildFieldLabelResolver(),
            loadOrderMail({
                orderNumber: String(order.number ?? order.order_id),
                orderId: order.order_id,
            }),
            /**
             * Советы бота-РОПа по заказу: текст лежит в задаче дня, отдельной
             * таблицы под них нет и не нужно. Карточка показывает их своим окном
             * рядом с комментарием менеджера (решение владельца 05.10.2026).
             */
            supabase
                .from('sales_rop_task')
                .select('plan_date, reason_text, note_written_at')
                .eq('order_id', order.order_id)
                .not('reason_text', 'is', null)
                .order('plan_date', { ascending: false })
                .limit(10),
            loadClientInfo(customerId),
            loadHistory(order.order_id),
            // Статусы в истории лежат кодами ('novyi-1'). Человеку нужен их русский
            // вид и цвет: имя — с доски «Статусы и переходы», цвет — её группы
            // (закон «в интерфейсе только человеческий язык»).
            Promise.all([
                supabase.from('crm_statuses').select('code, external_code, name, group_id'),
                supabase.from('crm_status_groups').select('id, color'),
            ]),
            // 5. Fetch AI Priority Analysis
            supabase
                .from('order_priorities')
                .select('*')
                .eq('order_id', order.id)
                .maybeSingle(),
            // 6. Fetch Anna's Insights
            supabase
                .from('order_metrics')
                .select('insights')
                .eq('retailcrm_order_id', order.order_id)
                .maybeSingle(),
            // Имя, цвет и этап статуса — одна функция на проект: цвета назначены
            // людьми на экране статусов, выдумывать свои нельзя.
            loadStatusPalette(),
        ]);
        const { clientCardId, clientCompanyName } = clientInfo;
        const { rawHistory, userNames } = historyInfo;

        const ropNotes = ((ropTasks ?? []) as any[])
            .filter((row) => String(row.reason_text ?? '').trim())
            .map((row) => ({ date: row.plan_date, text: String(row.reason_text).trim() }));

        const emails = [
            ...mail.map((entry) => ({
                id: entry.id,
                date: entry.date,
                type: entry.party ? `${entry.type} · ${entry.party}` : entry.type,
                fieldCode: entry.source,
                text: entry.text,
                // Тема и текст письма — карточка показывает именно их. Без этих
                // полей лента писала «Без темы» и «текст не сохранён», хотя
                // письмо лежало в базе целиком.
                subject: entry.subject,
                body: entry.body,
                party: entry.party,
                partyEmail: entry.partyEmail,
                attachments: entry.attachments,
                // Сами файлы: имя, размер и письмо, из которого качать.
                attachmentList: entry.attachmentList,
                emailId: entry.emailId,
                source: entry.source,
            })),
            ...((events ?? []).map((e) => ({
                id: `history-${e.occurred_at}-${e.field}`,
                date: e.occurred_at,
                type: fieldLabel(e.field),
                fieldCode: e.field,
                text: formatEventValue(e.new_value),
                subject: null,
                body: null,
                attachments: 0,
                attachmentList: [],
                emailId: null,
                source: 'retailcrm',
            }))),
        ].sort((left, right) => String(right.date ?? '').localeCompare(String(left.date ?? '')));

        const groupColor = new Map<string, string | null>(
            ((ownGroupRows as any[]) ?? []).map((g) => [String(g.id), g.color || null]),
        );
        const statusPalette: Record<string, { name: string; color: string | null }> = {};
        for (const row of ((ownStatusRows as any[]) ?? [])) {
            // Статус опознаём по обоим кодам: свой — основной, external_code
            // остался у заказов, созданных до отвязки от RetailCRM.
            for (const code of statusKeysOf(row)) {
                statusPalette[code] = {
                    name: String(row.name || code),
                    color: groupColor.get(String(row.group_id)) ?? null,
                };
            }
        }

        const asStatus = (value: string) => statusPalette[value]?.name ?? value;

        const history = ((rawHistory as any[]) ?? []).map((h) => ({
            field: h.field,
            field_label: fieldLabel(h.field),
            old_value: h.field === 'status' ? asStatus(formatEventValue(h.old_value)) : formatEventValue(h.old_value),
            new_value: h.field === 'status' ? asStatus(formatEventValue(h.new_value)) : formatEventValue(h.new_value),
            old_status_code: h.field === 'status' ? formatEventValue(h.old_value) || null : null,
            new_status_code: h.field === 'status' ? formatEventValue(h.new_value) || null : null,
            user_data: h.user_data?.id != null
                ? userNames.get(Number(h.user_data.id)) ?? { firstName: 'RetailCRM', lastName: '' }
                // Человек без номера менеджера (владелец, ОКК) — по имени (доработка 105).
                : h.user_data?.name ? { firstName: String(h.user_data.name), lastName: '' }
                : { firstName: 'Система', lastName: '' },
            occurred_at: h.occurred_at,
        }));

        const statusRow = statusPaletteMap.get(String(order.status)) ?? null;

        // Return structured data
        return NextResponse.json({
            // Палитра статусов — для плашек в истории, как в RetailCRM.
            statusPalette,
            statusColor: groupColor.get(String(findStatus(((ownStatusRows as any[]) ?? []), order.status)?.group_id)) || statusRow?.color || null,
            statusName: statusRow?.name || findStatus(((ownStatusRows as any[]) ?? []), order.status)?.name || null,
            statusGroup: statusRow?.groupName || null,
            order: {
                ...order,
                manager_name: order.managers ? `${order.managers.first_name || ''} ${order.managers.last_name || ''}`.trim() : 'Не определен'
            },
            priority: priority, // Return priority data
            // Только сводка новой Анны: старые писались по пустым данным.
            insights: isCurrentInsight(metrics?.insights) ? metrics!.insights : null,
            calls,
            emails: emails,
            ropNotes,
            clientCompanyName,
            clientCardId,
            history: history || [],
            raw_payload: order.raw_payload
        });

    } catch (e: any) {
        console.error('Order Details Error:', e);
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}

/**
 * Карточка клиента заказа и название компании.
 *
 * Название компании заказчика. В заказе `customer` часто лежит одним
 * идентификатором — у своих заявок там только `{id, type}`, — и поле
 * «Компания» в карточке показывало прочерк, хотя карточка клиента
 * заполнена (Лена Парфёнова 05.10.2026, заказ 900048). Берём название
 * оттуда, где оно живёт, — из карточки клиента.
 *
 * Какую карточку открывать по кнопкам «карточка заказчика» и «править в
 * карточке клиента». Заказ бывает заведён на живого человека, а не на
 * компанию — тогда это компания, где он контактное лицо (см.
 * lib/own-crm/clients.ts). Нет и её — отдаём null, карточка объясняет
 * менеджеру, что завести.
 */
async function loadClientInfo(customerId: unknown): Promise<{ clientCardId: any; clientCompanyName: string | null }> {
    const clientCardId = await clientCardIdForOrder(customerId as any);
    let clientCompanyName: string | null = null;
    if (clientCardId) {
        const { data: client } = await supabase
            .from('clients')
            .select('company_name, "legalName", full_name')
            .eq('id', String(clientCardId))
            .maybeSingle();
        const row = client as any;
        clientCompanyName = row?.company_name || row?.legalName || row?.full_name || null;
    }
    return { clientCardId, clientCompanyName };
}

/** 4. История изменений заказа — канонический order_history_log, с именами авторов. */
async function loadHistory(orderId: unknown) {
    const { data: rawHistory } = await supabase
        .from('order_history_log')
        .select('field, old_value, new_value, occurred_at, user_data')
        .eq('retailcrm_order_id', orderId)
        .order('occurred_at', { ascending: false });

    // Автора изменения CRM отдаёт как {id}; имя подставляем из справочника
    // менеджеров, иначе в интерфейсе будет голый код (закон: только
    // человеческий язык).
    const historyUserIds = Array.from(
        new Set(((rawHistory as any[]) ?? [])
            .map((h) => h.user_data?.id)
            .filter((id: any) => id != null)
            .map(Number)),
    );
    const userNames = new Map<number, { firstName: string; lastName: string }>();
    if (historyUserIds.length) {
        const { data: mgrs } = await supabase
            .from('managers')
            .select('id, first_name, last_name')
            .in('id', historyUserIds);
        for (const m of (mgrs as any[]) ?? []) {
            userNames.set(Number(m.id), { firstName: m.first_name || '', lastName: m.last_name || '' });
        }
    }
    return { rawHistory, userNames };
}
