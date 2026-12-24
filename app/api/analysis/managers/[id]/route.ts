// @ts-nocheck
import { NextResponse } from 'next/server';
import { supabase } from '@/utils/supabase';
import { loadStatusPalette } from '@/lib/own-crm/status-code';
import { detectViolations } from '@/lib/violations';
import { loadContactsReport } from '@/lib/analytics/contacts-report';

export const dynamic = 'force-dynamic';

export async function GET(
    request: Request,
    { params }: { params: { id: string } }
) {
    const managerId = parseInt(params.id);
    if (isNaN(managerId)) {
        return NextResponse.json({ error: 'Invalid manager ID' }, { status: 400 });
    }

    try {
        // 1. Fetch Manager Info
        const { data: manager, error: managerError } = await supabase
            .from('managers')
            .select('*')
            .eq('id', managerId)
            .single();

        if (managerError || !manager) {
            console.log(`[ManagerAPI] Manager ${managerId} not found in DB`);
            return NextResponse.json({ error: 'Manager not found' }, { status: 404 });
        }

        // 2. Define Date Range
        const endDateObj = new Date();
        const endDate = endDateObj.toISOString();
        endDateObj.setDate(endDateObj.getDate() - 30);
        const startStr = endDateObj.toISOString();

        // 3. Звонки, на которых говорил этот менеджер, и цифры «Детального отчёта» —
        // одним источником. Раньше звонки искали по заказам менеджера, а база
        // отдавала только тысячу заказов из двенадцати: вместо 700 звонков
        // в профиле было два.
        const report = await loadContactsReport({ id: managerId, name: '' });
        const { talks, minutes, letters, orders } = report.rows[0];

        // Приоритет заказа — отдельной выборкой, он показывается цветом.
        const linkedOrderIds = Array.from(new Set(Array.from(report.callOrders.values(), (o) => o.order_id)));
        const priorityByOrder = new Map<number, string>();
        for (let i = 0; i < linkedOrderIds.length; i += 300) {
            const { data } = await supabase
                .from('order_priorities')
                .select('order_id, level')
                .in('order_id', linkedOrderIds.slice(i, i + 300));
            for (const p of ((data ?? []) as any[])) priorityByOrder.set(Number(p.order_id), String(p.level));
        }

        const callIds = report.calls.map((c) => c.callId);
        const rawById = new Map<string, any>();
        for (let i = 0; i < callIds.length; i += 300) {
            const { data } = await supabase
                .from('raw_telphin_calls')
                .select('telphin_call_id, started_at, duration_sec, recording_url, transcript, is_answering_machine')
                .in('telphin_call_id', callIds.slice(i, i + 300));
            for (const c of ((data ?? []) as any[])) rawById.set(String(c.telphin_call_id), c);
        }

        const formattedCalls = report.calls
            .map((c) => {
                const raw = rawById.get(c.callId);
                const order = report.callOrders.get(c.callId.toUpperCase());
                return {
                    id: c.callId,
                    timestamp: c.startedAt,
                    duration: c.seconds,
                    answered: c.answered,
                    record_url: raw?.recording_url ?? null,
                    transcript: raw?.transcript ?? null,
                    is_answering_machine: raw?.is_answering_machine ?? null,
                    call_order_matches: order
                        ? [{ orders: { ...order, priority: priorityByOrder.get(order.order_id) || 'black' } }]
                        : [],
                };
            })
            .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

        // 4. Fetch Violations (using the library, then filtering)
        const allViolations = await detectViolations(startStr, endDate);
        const managerViolations = allViolations.filter(v => v.manager_id === managerId);

        // 5. Fetch Statuses for reference
        // Как показать статус — одна функция на проект: имя с доски, цвет этапа.
        const statusMap: Record<string, { name: string, color?: string }> = {};
        (await loadStatusPalette()).forEach((look, code) => {
            statusMap[code] = { name: look.name, color: look.color ?? undefined };
        });

        // Enrich calls with status names & colors
        const enrichedCalls = formattedCalls?.map(c => ({
            ...c,
            call_order_matches: c.call_order_matches?.map((m: any) => ({
                ...m,
                orders: {
                    ...m.orders,
                    status_name: statusMap[m.orders.status]?.name || m.orders.status,
                    status_color: statusMap[m.orders.status]?.color
                }
            }))
        }));

        return NextResponse.json({
            manager,
            stats: {
                total_calls: enrichedCalls?.length || 0,
                total_violations: managerViolations.length,
                contacts: { talks, minutes, letters, orders, from: report.from, to: report.to },
            },
            violations: managerViolations.slice(0, 50),
            calls: enrichedCalls || [], // Full history for the audit period (30 days)
        });

    } catch (e: any) {
        console.error('[ManagerAPI Error]', e);
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}
