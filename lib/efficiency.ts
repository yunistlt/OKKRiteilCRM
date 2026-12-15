// ОТВЕТСТВЕННЫЙ: АННА (Бизнес-аналитик) — Оценка эффективности и скорости работы менеджера.
import { supabase } from '@/utils/supabase';
import { whereCallIds } from '@/lib/call-order-link';

type StatusSettingRow = {
    code?: string | null;
};

type ManagerSettingRow = {
    id: number;
};

type HistoryEventRow = {
    order_id: number;
    created_at: string;
    new_value?: string | null;
    manager_id?: number | null;
};

type CallMatchRow = {
    order_id: number;
};

type RawCallRow = {
    id?: string;
    is_answering_machine?: boolean | null;
};

type ManagerRow = {
    id: number;
    first_name?: string | null;
    last_name?: string | null;
};

export interface EfficiencyReport {
    manager_id: number;
    manager_name: string;
    total_minutes: number;
    processed_orders: number; // Count of unique orders touched
}

export async function calculateEfficiency(startDate: string, endDate: string) {
    console.log(`[Efficiency] Calculating from ${startDate} to ${endDate}`);

    // 1. Get Working Statuses (The Whitelist)
    const { data: workingSettings } = await supabase
        .from('status_settings')
        .select('code')
        .eq('is_working', true);

    const workingCodes = new Set(((workingSettings || []) as StatusSettingRow[]).map((s) => s.code));
    console.log(`[Efficiency] Found ${workingCodes.size} working statuses`);

    // 1b. Fetch Controlled Managers
    const { data: controlledRaw } = await supabase.from('manager_settings').select('id').eq('is_controlled', true);
    const controlledIds = new Set(((controlledRaw || []) as ManagerSettingRow[]).map((m) => m.id));
    const isControlActive = controlledIds.size > 0;

    // 2. Get History Events (Only Status Changes)
    const { data: events, error } = await supabase
        .from('order_history')
        .select('*')
        .eq('field_name', 'status')
        .gte('created_at', startDate)
        .lte('created_at', endDate)
        .order('order_id', { ascending: true })
        .order('created_at', { ascending: true }); // Crucial for timeline reconstruction

    if (error) {
        console.error('[Efficiency] History fetch error:', error.message);
        return [];
    }
    if (!events || events.length === 0) return [];

    console.log(`[Efficiency] Processing ${events.length} status events`);

    // 3. Group by Order to reconstruct timeline
    const orders: Record<number, any[]> = {};
    (events as HistoryEventRow[]).forEach((e) => {
        if (!orders[e.order_id]) orders[e.order_id] = [];
        orders[e.order_id].push(e);
    });

    // 4. Calculate Time per Manager
    const managerTime: Record<number, number> = {};
    const managerOrders: Record<number, Set<number>> = {};

    Object.values(orders).forEach(orderEvents => {
        // Iterate through timeline
        for (let i = 0; i < orderEvents.length - 1; i++) {
            const current = orderEvents[i];
            const next = orderEvents[i + 1];

            const status = current.new_value; // The status SET at this moment
            const managerId = current.manager_id; // Who set it

            // Logic: If I put order in "Working Status", the timer runs until the NEXT status change.
            if (workingCodes.has(status) && managerId) {
                // Filter by Controlled Managers
                if (isControlActive && !controlledIds.has(managerId)) continue;

                const start = new Date(current.created_at).getTime();
                const end = new Date(next.created_at).getTime();
                const diffMinutes = (end - start) / 1000 / 60;

                if (diffMinutes > 0) {
                    if (!managerTime[managerId]) managerTime[managerId] = 0;
                    managerTime[managerId] += diffMinutes;

                    if (!managerOrders[managerId]) managerOrders[managerId] = new Set();
                    managerOrders[managerId].add(current.order_id);
                }
            }
        }
    });

    // 5. Refine Processed Orders (Exclude those with only AM calls if possible)
    // To do this strictly, we need to know which orders had at least one "REAL" (non-AM) call
    // 5. Refine Processed Orders (Exclude those with only AM calls if possible)
    // To do this strictly, we need to know which orders had at least one "REAL" (non-AM) call
    const { data: allCallsInPeriod } = await supabase
        .from('raw_telphin_calls')
        .select('id: telphin_call_id, is_answering_machine')
        .gte('started_at', startDate)
        .lte('started_at', endDate);

    // Автоответчик разговором не считается: заказ, по которому «дозвонились» до
    // робота, обработанным не стал.
    const realCalls = ((allCallsInPeriod || []) as RawCallRow[]).filter((c) => c.is_answering_machine !== true);

    // Заказ звонка — через общую связь: привязка из RetailCRM основная, наш
    // матчинг по телефону запасной. Раньше здесь стоял джойн матчинга, и заказ
    // мог попасть в «обработанные» по чужому разговору.
    const realCallIds = realCalls.map((c: any) => String(c.id)).filter(Boolean);
    const ordersWithRealContact = new Set<number>();
    for (let i = 0; i < realCallIds.length; i += 300) {
        const { data: links } = await whereCallIds(supabase
            .from('call_order_link')
            .select('order_id'), realCallIds.slice(i, i + 300));
        for (const l of ((links ?? []) as any[])) ordersWithRealContact.add(Number(l.order_id));
    }

    // 6. Fetch Manager Metadata
    const knownManagerIds = Object.keys(managerTime).map(Number);
    let managerNames: Record<number, string> = {};

    if (knownManagerIds.length > 0) {
        const { data: managers } = await supabase
            .from('managers')
            .select('id, first_name, last_name')
            .in('id', knownManagerIds);

        if (managers) {
            (managers as ManagerRow[]).forEach((m) => {
                managerNames[m.id] = `${m.first_name || ''} ${m.last_name || ''}`.trim() || `Manager #${m.id}`;
            });
        }
    }

    // 7. Format Output
    const report: EfficiencyReport[] = Object.keys(managerTime).map(mId => {
        const id = Number(mId);
        const allOrders = managerOrders[id] || new Set();
        // Intersection: Only count orders where manager had at least one REAL call
        const realProcessedCount = Array.from(allOrders).filter(oId => ordersWithRealContact.has(oId)).length;

        return {
            manager_id: id,
            manager_name: managerNames[id] || `Manager #${id}`,
            total_minutes: Math.round(managerTime[id]),
            processed_orders: realProcessedCount
        };
    });

    return report.sort((a, b) => b.total_minutes - a.total_minutes);
}
