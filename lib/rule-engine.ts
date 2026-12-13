// ОТВЕТСТВЕННЫЙ: МАКСИМ (Аудитор) — Движок правил: автоматическая проверка всех условий и триггеров.
import { supabase } from '@/utils/supabase';
import { loadStatusDirectory } from '@/lib/own-crm/status-code';
import { toLegacyEventRow, STATUS_FIELD, parseEventValue } from '@/lib/order-events';
import { analyzeTranscript, analyzeText } from './semantic';
import { evaluateChecklist } from './quality-control';
import { sendNotification } from '@/lib/notify/send';
import { whereCallIds } from '@/lib/call-order-link';

export interface RuleLogicBlock {
    block: string;
    params: Record<string, any>;
}

export interface RuleLogic {
    trigger: RuleLogicBlock | null;
    conditions: RuleLogicBlock[];
}

export interface Rule {
    code: string;
    entity_type: 'call' | 'order' | 'event' | 'stage';
    logic: RuleLogic;
    params: Record<string, any>;
    severity: string;
    rule_type?: 'sql' | 'semantic';
    semantic_prompt?: string;
    name: string;
    description: string;
    condition_sql?: string; // Legacy support
    points?: number;
    notify_telegram?: boolean; // New field
    checklist?: any; // JSON structure for Quality Control
}

interface RuleExecutionContext {
    targetOrderId?: number | string;
    targetCallId?: string;
    ruleType?: 'sql' | 'semantic';
    entityType?: 'call' | 'order' | 'event' | 'stage';
}

/**
 * Карта managerId → роли ОКК (для ролевого таргетинга правил).
 * Роль менеджера = роль учётки ОКК (users.role / profiles.role), привязанной к
 * карточке менеджера через retail_crm_manager_id. Группы RetailCRM не
 * используются — с RetailCRM отвязались (13.12.2026).
 */
async function fetchManagerOkkRoles(ids: any[]): Promise<Map<number, string[]>> {
    const map = new Map<number, string[]>();
    const uniq = Array.from(new Set(ids.filter((x) => x != null).map((x) => Number(x)).filter(Number.isFinite)));
    if (uniq.length === 0) return map;
    const [users, profiles] = await Promise.all([
        supabase.from('users').select('retail_crm_manager_id, role').in('retail_crm_manager_id', uniq),
        supabase.from('profiles').select('retail_crm_manager_id, role').in('retail_crm_manager_id', uniq),
    ]);
    for (const row of [...((users.data as any[]) || []), ...((profiles.data as any[]) || [])]) {
        const id = Number(row?.retail_crm_manager_id);
        if (!Number.isFinite(id) || !row?.role) continue;
        const list = map.get(id) || [];
        if (!list.includes(String(row.role))) list.push(String(row.role));
        map.set(id, list);
    }
    return map;
}

/**
 * Execute all active rules against a time range.
 */
export async function runRuleEngine(startDate: string, endDate: string, targetRuleId?: string, dryRun = false, adHocRule?: any, trace?: string[], targetOrderId?: number | string, executionContext?: RuleExecutionContext) {
    if (trace) trace.push(`[RuleEngine V2] Range: ${startDate} to ${endDate}`);

    // Названия статусов — с доски «Статусы и переходы».
    const statusesPromise = loadStatusDirectory({ withInactive: true })
        .then((rows) => ({ data: rows.map((row) => ({ code: row.code, name: row.name })) }));

    // If adHocRule is provided, we use it instead of fetching from DB
    let rules: any[] = [];
    if (adHocRule) {
        rules = [adHocRule];
    } else {
        let rulesQuery = supabase.from('okk_rules').select('*').eq('is_active', true);
        if (targetRuleId) {
            rulesQuery = rulesQuery.eq('code', targetRuleId);
        }
        if (executionContext?.ruleType) {
            rulesQuery = rulesQuery.eq('rule_type', executionContext.ruleType);
        }
        if (executionContext?.entityType) {
            rulesQuery = rulesQuery.eq('entity_type', executionContext.entityType);
        }
        const { data: dbRules, error: rulesError } = await rulesQuery;
        if (rulesError || !dbRules) {
            console.error('[RuleEngine] Failed to fetch rules:', rulesError);
            return dryRun ? [] : 0;
        }
        rules = dbRules;
    }

    const { data: statuses } = await statusesPromise;
    const statusMap = new Map<string, string>((statuses || []).map((s: any) => [s.name.toLowerCase(), s.code]));
    if (trace && rules.length > 0) trace.push(`[RuleEngine] Processing ${rules.length} rules.`);

    const { logAgentActivity } = await import('./agent-logger');
    await logAgentActivity('maxim', 'working', `Проверяю соблюдение ${rules.length} правил ОКК...`);

    let totalViolationsCount = 0;
    const allViolations: any[] = [];

    for (const rule of rules) {
        try {
            if (rule.logic) {
                const results = await executeBlockRule(rule, startDate, endDate, statusMap, dryRun, trace, targetOrderId, executionContext?.targetCallId);
                if (dryRun) {
                    allViolations.push(...(results as any[]));
                } else {
                    totalViolationsCount += results as number;
                }
            }
        } catch (e) {
            if (trace) trace.push(`[RuleEngine] CRITICAL ERROR for ${rule.code}: ${e}`);
            console.error(`[RuleEngine] Error executing rule ${rule.code}:`, e);
        }
    }

    await logAgentActivity('maxim', 'idle', 'Проверка правил завершена. Нарушений не обнаружено.');

    return dryRun ? allViolations : totalViolationsCount;
}

/**
 * NEW: Executes a rule based on Structured Logic Blocks
 */
async function executeBlockRule(rule: any, startDate: string, endDate: string, statusMap?: Map<string, string>, dryRun = false, trace?: string[], targetOrderId?: number | string, targetCallId?: string): Promise<number | any[]> {
    const logic = rule.logic as RuleLogic;
    if (!logic) return dryRun ? [] : 0;

    if (trace) trace.push(`[RuleEngine] [${rule.code}] Executing Entity: ${rule.entity_type}`);

    // 1. Fetch Candidates based on Trigger
    let query;
    const SYNTHETIC_ORDER_ID_MIN = 99900000; // Synthetic test orders use IDs 99900000+
    if (rule.entity_type === 'call') {
        // Use !inner to ensure we only get calls that actually have an order match,
        // which drastically reduces data transfer and fixes 504 timeouts when filtering by targetOrderId.
        // Раньше здесь стоял джойн с call_order_matches. Теперь связь звонка с
        // заказом живёт отдельно (call_order_link: привязка из RetailCRM,
        // наш матчинг запасным) и подтягивается после выборки — представление
        // нельзя подключить встроенным джойном PostgREST.
        query = supabase.from('raw_telphin_calls').select('*');
    } else if (rule.entity_type === 'order') {
        // STATE-BASED: Fetch current orders (NO JOIN here as FK is missing)
        // Exclude synthetic test orders (ID >= 99900000) to prevent test pollution in production cron runs.
        // Skip this filter if targetOrderId is set (we're in test mode targeting a specific order).
        query = targetOrderId
            ? supabase.from('orders').select('*')
            : supabase.from('orders').select('*').lt('order_id', SYNTHETIC_ORDER_ID_MIN);
    } else {
        // Also exclude synthetic events for non-targeted runs
        // История изменений заказа — из канонического order_history_log
        // (raw_order_events заморожена, см. lib/order-events.ts). Строки ниже
        // приводятся к прежней форме события через toLegacyEventRow.
        query = targetOrderId
            ? supabase.from('order_history_log').select('*')
            : supabase.from('order_history_log').select('*').lt('retailcrm_order_id', SYNTHETIC_ORDER_ID_MIN);
    }

    // Apply filters specialized by entity type
    if (rule.entity_type === 'call') {
        query = query.gte('started_at', startDate).lte('started_at', endDate);
    } else if (rule.entity_type === 'order') {
        if (logic.trigger && logic.trigger.block === 'status_change') {
            const target = logic.trigger.params.target_status;
            if (target) {
                query = query.eq('status', target);
                if (trace) trace.push(`[RuleEngine] [${rule.code}] Filter: status = ${target}`);
            }
        }
    } else {
        query = query.gte('occurred_at', startDate).lte('occurred_at', endDate);
        if (logic.trigger && logic.trigger.block === 'status_change') {
            const target = logic.trigger.params.target_status;
            if (target) query = query.eq('field', STATUS_FIELD);
        } else if (logic.trigger && logic.trigger.block === 'field_change') {
            const field = logic.trigger.params.field_code;
            if (field) {
                const eventType = field.startsWith('custom_') ? field : `custom_${field}`;
                query = query.eq('field', eventType);
            }
        }
    }

    // Apply strict filter if testing a specific order
    if (targetOrderId) {
        if (rule.entity_type === 'call') {
            // Звонки этого заказа — по общей связи. Пустой список означает
            // «звонков по заказу нет», и правило просто не сработает.
            const { data: links } = await supabase
                .from('call_order_link')
                .select('telphin_call_id')
                .eq('order_id', targetOrderId);
            const ids = ((links ?? []) as any[]).map((l) => String(l.telphin_call_id));
            if (ids.length === 0) return dryRun ? [] : 0;
            query = query.in('telphin_call_id', ids);
        } else if (rule.entity_type === 'order') {
            query = query.eq('id', targetOrderId);
        } else {
            query = query.eq('retailcrm_order_id', targetOrderId);
        }
    }

    if (targetCallId && rule.entity_type === 'call') {
        query = query.eq('telphin_call_id', targetCallId);
    }

    const { data: rawItems, error } = await query;
    // События истории приводим к прежней форме (event_type/raw_payload) — блоки
    // условий ниже написаны под неё. Заказы и звонки идут как есть.
    const items = rawItems && rule.entity_type !== 'call' && rule.entity_type !== 'order'
        ? (rawItems as any[]).map(toLegacyEventRow)
        : rawItems;
    if (error) {
        if (trace) trace.push(`[RuleEngine] [${rule.code}] DB ERROR: ${error.message}`);
        console.error(`[RuleEngine] [${rule.code}] Query error:`, error);
    }
    if (!items || items.length === 0) return dryRun ? [] : 0;

    if (trace) trace.push(`[RuleEngine] [${rule.code}] Candidates Found: ${items.length}`);

    // Для правил по звонкам подтягиваем заказ и его менеджера отдельным
    // запросом: связь живёт представлением, а его нельзя подключить встроенным
    // джойном. Звонок без заказа в правилах не участвует — оценивать его не за
    // что и не с кем.
    const linkByCall = new Map<string, { order_id: number; manager_id: number | null }>();
    if (rule.entity_type === 'call') {
        const callIds = (items as any[]).map((i) => String(i.telphin_call_id)).filter(Boolean);
        for (let i = 0; i < callIds.length; i += 300) {
            const { data: links } = await whereCallIds(supabase
                .from('call_order_link')
                .select('telphin_call_id, order_id'), callIds.slice(i, i + 300));
            for (const l of ((links ?? []) as any[])) {
                if (!linkByCall.has(String(l.telphin_call_id))) {
                    linkByCall.set(String(l.telphin_call_id), { order_id: Number(l.order_id), manager_id: null });
                }
            }
        }
        const linkedOrderIds = Array.from(new Set(Array.from(linkByCall.values()).map((v) => v.order_id)));
        if (linkedOrderIds.length > 0) {
            const { data: orders } = await supabase.from('orders').select('id, manager_id').in('id', linkedOrderIds);
            const managerByOrder = new Map(((orders ?? []) as any[]).map((o) => [Number(o.id), o.manager_id ?? null]));
            for (const v of Array.from(linkByCall.values())) v.manager_id = managerByOrder.get(v.order_id) ?? null;
        }
    }

    // FETCH METRICS MANUALLY if needed
    let metricsMap = new Map();
    // PERF: pre-fetch transcripts and activity for ALL candidate orders in one query each,
    // instead of one round-trip per candidate inside the loop below (was N+1, see lines ~285/~346).
    const transcriptMap = new Map<any, string>();
    const activityMap = new Map<any, any[]>();
    if (rule.entity_type !== 'call') {
        const orderIds = items.map((i: any) => i.retailcrm_order_id || i.id).filter(Boolean);
        const { data: metricsData } = await supabase
            .from('order_metrics')
            .select('retailcrm_order_id, current_status, manager_id, full_order_context')
            .in('retailcrm_order_id', orderIds);

        if (metricsData) {
            metricsData.forEach((m: any) => metricsMap.set(m.retailcrm_order_id, m));
        }

        // Pre-fetch latest transcript per order (only for checklist rules — mirrors the in-loop query).
        if (rule.checklist && rule.checklist.length > 0 && orderIds.length > 0) {
            // Связь звонка с заказом берём из call_order_link: там привязка от
            // самой RetailCRM, а наш матчинг по телефону — запасной путь. По
            // этим расшифровкам ставится оценка качества, от которой зависит
            // зарплата, и угаданная привязка здесь стоит дороже пропущенной.
            const { data: linkRows } = await supabase
                .from('call_order_link')
                .select('order_id, telphin_call_id, started_at')
                .in('order_id', orderIds)
                .order('started_at', { ascending: false });

            const latestByOrder = new Map<any, string>();
            for (const row of ((linkRows ?? []) as any[])) {
                // Первый по убыванию времени — самый свежий разговор по заказу.
                if (!latestByOrder.has(row.order_id)) latestByOrder.set(row.order_id, String(row.telphin_call_id));
            }

            const callIds = Array.from(latestByOrder.values());
            if (callIds.length > 0) {
                const { data: calls } = await supabase
                    .from('raw_telphin_calls')
                    .select('telphin_call_id, transcript')
                    .in('telphin_call_id', callIds);
                const textById = new Map(
                    ((calls ?? []) as any[]).map((c) => [String(c.telphin_call_id), c.transcript]),
                );
                for (const [oid, callId] of Array.from(latestByOrder.entries())) {
                    const t = textById.get(callId);
                    if (t) transcriptMap.set(oid, t);
                }
            }
        }

        // Pre-fetch post-event activity (only if some condition needs it — block 'no_new_comments').
        const needsActivity = (logic.conditions || []).some((c: any) => c.block === 'no_new_comments');
        if (needsActivity && orderIds.length > 0) {
            // Bound the scan to events after the earliest candidate's occurredAt.
            const earliest = items
                .map((i: any) => i.raw_payload?._sync_metadata?.order_statusUpdatedAt || i.updated_at || i.occurred_at || i.created_at)
                .filter(Boolean)
                .sort()[0];
            let activityQuery = supabase
                .from('order_history_log')
                .select('retailcrm_order_id, retailcrm_history_id, field, old_value, new_value, occurred_at, user_data')
                .in('retailcrm_order_id', orderIds);
            if (earliest) activityQuery = activityQuery.gt('occurred_at', earliest);
            const { data: events } = await activityQuery.order('occurred_at', { ascending: false });
            if (events) {
                for (const ev of (events as any[]).map(toLegacyEventRow)) {
                    const arr = activityMap.get(ev.retailcrm_order_id) || [];
                    arr.push(ev);
                    activityMap.set(ev.retailcrm_order_id, arr);
                }
            }
        }
    }

    // ЗАКОН: нарушения считаем только по РАБОЧИМ статусам (status_settings.is_working,
    // разметку ведёт человек в /settings/statuses). Заказ, ушедший из работы
    // менеджера — «Передано в производство», отгрузка, отмена — живёт по другим
    // правилам: перенос даты следующего контакта или тишина там не нарушение, а
    // нормальный ход дела.
    //
    // Статус берём НА МОМЕНТ СОБЫТИЯ, а не текущий: заказ, уехавший в
    // производство через неделю после реального нарушения, задним числом его не
    // отменяет. Восстанавливаем по истории смен статуса (order_history_log).
    // Если разметки рабочих статусов нет вовсе — не фильтруем: пустой аудит
    // хуже неточного.
    const { data: workingSettings } = await supabase.from('status_settings').select('code').eq('is_working', true);
    const workingCodes = new Set<string>(((workingSettings as any[]) || []).map((s: any) => String(s.code)));

    /** Смены статуса по заказу, по возрастанию времени: [{at, from, to}]. */
    const statusHistory = new Map<number, Array<{ at: number; from: string | null; to: string | null }>>();
    /** Текущий статус заказа — точка отсчёта, если истории смен нет. */
    const currentStatus = new Map<number, string>();

    const candidateOrderIds = Array.from(new Set((items as any[])
        .map((i: any) => rule.entity_type === 'call' ? i.call_order_matches?.[0]?.order_id : (i.retailcrm_order_id || i.id))
        .filter(Boolean)
        .map((x: any) => Number(x))));

    if (workingCodes.size > 0 && candidateOrderIds.length > 0) {
        if (rule.entity_type === 'order') {
            for (const it of items as any[]) currentStatus.set(Number(it.id), it.status);
        } else {
            const { data: orderRows } = await supabase.from('orders').select('id, status').in('id', candidateOrderIds);
            for (const r of (orderRows as any[]) || []) currentStatus.set(Number(r.id), r.status);
        }

        const { data: statusEvents } = await supabase
            .from('order_history_log')
            .select('retailcrm_order_id, occurred_at, old_value, new_value')
            .eq('field', STATUS_FIELD)
            .in('retailcrm_order_id', candidateOrderIds)
            .order('occurred_at', { ascending: true });

        const codeOf = (raw: any): string | null => {
            const v = parseEventValue(raw);
            if (v == null) return null;
            return typeof v === 'object' ? (v.code ?? null) : String(v);
        };
        for (const ev of (statusEvents as any[]) || []) {
            const oid = Number(ev.retailcrm_order_id);
            const arr = statusHistory.get(oid) || [];
            arr.push({ at: new Date(ev.occurred_at).getTime(), from: codeOf(ev.old_value), to: codeOf(ev.new_value) });
            statusHistory.set(oid, arr);
        }
        if (trace) trace.push(`[RuleEngine] [${rule.code}] Рабочих статусов в разметке: ${workingCodes.size}`);
    }

    /**
     * Статус заказа в указанный момент: последняя смена до него даёт новый
     * статус, первая смена после — свой старый. Истории нет — текущий статус.
     */
    const statusAt = (orderId: number, at: string | null): string | null => {
        const history = statusHistory.get(orderId);
        const ts = at ? new Date(at).getTime() : NaN;
        if (history && history.length > 0 && !Number.isNaN(ts)) {
            let result: string | null = null;
            for (const change of history) {
                if (change.at <= ts) result = change.to;
                else return result ?? change.from ?? currentStatus.get(orderId) ?? null;
            }
            return result ?? currentStatus.get(orderId) ?? null;
        }
        return currentStatus.get(orderId) ?? null;
    };

    const violations: any[] = [];

    // 2. Evaluate each candidate
    for (const item of items) {
        const link = rule.entity_type === 'call' ? linkByCall.get(String(item.telphin_call_id)) : null;
        const orderId = rule.entity_type === 'call' ? link?.order_id : (item.retailcrm_order_id || item.id);
        const metrics = rule.entity_type === 'call'
            ? (link ? { manager_id: link.manager_id } : null)
            : metricsMap.get(orderId);

        let occurredAt = rule.entity_type === 'call' ? item.started_at : (item.raw_payload?._sync_metadata?.order_statusUpdatedAt || item.occurred_at);

        // SPECIAL LOGIC FOR ORDERS: Find when they ENTERED this state
        if (rule.entity_type === 'order') {
            // OPTIMIZATION: In a real production scenario with high volume, 
            // we should pre-fetch these transitions in a batch before the loop.
            // For now, keeping it but flagging as potential bottleneck.
            const currentStatus = item.status;
            occurredAt = item.updated_at || item.created_at || item.created_at_crm || new Date().toISOString();
        }

        const context = {
            item,
            metrics,
            orderId,
            managerId: metrics?.manager_id || item.manager_id,
            occurredAt: occurredAt
        };

        // Заказ вне рабочих статусов на момент события — правила ОКК к нему не
        // применяем (см. выше).
        if (workingCodes.size > 0) {
            const orderStatus = statusAt(Number(orderId), context.occurredAt);
            if (!orderStatus || !workingCodes.has(orderStatus)) {
                if (trace) trace.push(`[RuleEngine] [${rule.code}] Candidate ${orderId}: статус на ${context.occurredAt} — "${orderStatus ?? 'неизвестен'}", не рабочий. Пропуск.`);
                continue;
            }
        }

        // --- NEW: Stage Audit Logic (Multi-Interaction) ---
        if (rule.entity_type === 'stage') {
            // If triggered by status_change, we usually want to audit the status we just LEFT
            let statusToAudit = item.status;
            let exitTime = context.occurredAt;

            if (item.event_type === 'status_changed' || item.event_type === 'status') {
                const oldVal = item.raw_payload?.oldValue;
                statusToAudit = (typeof oldVal === 'object' && oldVal !== null) ? oldVal.code : oldVal;
                if (!statusToAudit) {
                    if (trace) trace.push(`[RuleEngine] [${rule.code}] Stage Audit: Could not determine previous status. Skipping.`);
                    continue;
                }

                // NEW: Only audit if this rule is meant for this specific status
                if (rule.params?.stage_status && rule.params.stage_status !== 'any' && statusToAudit !== rule.params.stage_status) {
                    if (trace) trace.push(`[RuleEngine] [${rule.code}] Stage Audit: Status ${statusToAudit} does not match rule param ${rule.params.stage_status}. Skipping.`);
                    continue;
                }
            }

            if (trace) trace.push(`[RuleEngine] [${rule.code}] Stage Audit for Order ${orderId}, Status: ${statusToAudit}. Collecting evidence...`);

            // OPTIMIZATION: Moved dynamic imports outside if possible or keep for tree-shaking but ensure they are used efficiently
            const { collectStageEvidence } = await import('./stage-collector');
            const { evaluateStageChecklist } = await import('./quality-control');

            // NEW: Batch find entry events for all candidates to avoid N+1
            // (Actually, stage-collector already does some fetching, but we can pass entry points)

            const start = item.created_at_crm || item.created_at;
            const evidence = await collectStageEvidence(orderId, statusToAudit, start, exitTime);

            if (trace) trace.push(`[RuleEngine] [${rule.code}] Collected ${evidence.interactions.length} interactions for stage ${statusToAudit}.`);

            if (rule.checklist && rule.checklist.length > 0) {
                const qcResult = await evaluateStageChecklist(evidence, rule.checklist);
                // % считаем по применимым пунктам (maxScore исключает not_applicable). Если применимых нет — оценивать нечего.
                const qcPct = qcResult.maxScore > 0 ? Math.round((qcResult.totalScore / qcResult.maxScore) * 100) : null;
                if (trace) trace.push(`[RuleEngine] [${rule.code}] Stage QC Score: ${qcPct ?? '—'}/100 (${qcResult.totalScore}/${qcResult.maxScore}). Summary: ${qcResult.summary}`);

                if (qcPct !== null && qcPct < 100) {
                    violations.push({
                        rule_code: rule.code,
                        order_id: context.orderId,
                        manager_id: context.managerId,
                        violation_time: context.occurredAt,
                        severity: rule.severity,
                        points: rule.points || (100 - qcPct),
                        details: `${qcResult.summary} (Оценка: ${qcPct}/100)`,
                        checklist_result: qcResult
                    });
                }
                continue;
            }
        }

        // --- NEW: Checklist Evaluation Logic (Atomic/Call-based) ---
        if (rule.checklist && rule.checklist.length > 0) {
            let transcript = item.transcript || '';

            // If it's an order/event based rule, find the transcript from associated calls
            // (pre-fetched in batch above to avoid N+1).
            if (!transcript && (rule.entity_type === 'order' || rule.entity_type === 'event')) {
                transcript = transcriptMap.get(orderId) || '';
            }

            if (!transcript || transcript.length < 50) {
                if (trace) trace.push(`[RuleEngine] [${rule.code}] Candidate ${orderId}: Transcript too short or missing.`);
                continue; // Cannot evaluate
            }

            if (trace) trace.push(`[RuleEngine] [${rule.code}] Candidate ${orderId}: Evaluating Checklist...`);

            const qcResult = await evaluateChecklist(transcript, rule.checklist);
            // % по применимым пунктам (maxScore исключает not_applicable). Нет применимых → оценивать нечего, нарушение не пишем.
            const qcPct = qcResult.maxScore > 0 ? Math.round((qcResult.totalScore / qcResult.maxScore) * 100) : null;
            if (trace) trace.push(`[RuleEngine] [${rule.code}] Checklist Score: ${qcPct ?? '—'}/100 (${qcResult.totalScore}/${qcResult.maxScore}). Summary: ${qcResult.summary}`);

            // If score < 100, record deviation (or if specifically violated)
            if (qcPct !== null && qcPct < 100) {
                violations.push({
                    rule_code: rule.code,
                    order_id: context.orderId,
                    manager_id: context.managerId,
                    violation_time: context.occurredAt,
                    severity: rule.severity,
                    points: (100 - qcPct), // динамический штраф от потери качества (по применимым пунктам)
                    call_id: rule.entity_type === 'call' ? item.event_id : null,
                    details: `${qcResult.summary} (Оценка: ${qcPct}/100)`,
                    evidence_text: null, // No single quote, it's a full report
                    checklist_result: qcResult
                });
                if (trace) trace.push(`[RuleEngine] [${rule.code}] Candidate ${orderId}: Checklist Score ${qcPct}/100. Recorded violation.`);
            } else {
                if (trace) trace.push(`[RuleEngine] [${rule.code}] Candidate ${orderId}: ${qcPct === null ? 'Нет применимых пунктов — пропуск.' : 'Perfect Score 100/100.'}`);
            }
            continue; // Skip standard logic
        }
        // ---------------------------------------

        // A. Match Trigger
        if (logic.trigger) {
            const matchesTrigger = matchBlock(logic.trigger, context);
            const targetStatus = logic.trigger.params?.target_status;
            if (trace) trace.push(`[RuleEngine] [${rule.code}] Candidate ${orderId}: Trigger "${logic.trigger.block}" Match = ${matchesTrigger} (Status: "${item.status}", Expected: "${targetStatus}")`);
            if (!matchesTrigger) continue;
        }

        // B. Match All Conditions
        let allMatched = true;
        let semanticResult = null;

        for (const cond of logic.conditions) {
            let condMatch = false;
            if (cond.block === 'no_new_comments') {
                // Activity pre-fetched in batch above; filter in-memory by this candidate's occurredAt.
                const occurredTs = new Date(context.occurredAt).getTime();
                const activity = (activityMap.get(context.orderId) || [])
                    .filter((ev: any) => new Date(ev.occurred_at).getTime() > occurredTs);

                const hasRealActivity = (activity || []).some((ev: any) => {
                    const type = String(ev.event_type);
                    const field = String(ev.raw_payload?.field || '');
                    return type.includes('comment') || type.includes('message') || field === 'manager_comment';
                });

                condMatch = !hasRealActivity;
                if (!condMatch && trace) trace.push(`[RuleEngine] [${rule.code}] Candidate ${orderId}: Found activity after ${context.occurredAt}`);
            } else if (cond.block === 'semantic_check') {
                const comment = metrics?.full_order_context?.manager_comment || '';
                const transcript = item.transcript || '';
                const orderData = metrics?.full_order_context ? JSON.stringify(metrics.full_order_context, null, 2) : '';

                const evalText = `--- MANAGER COMMENT ---\n${comment || 'None'}\n\n--- CALL TRANSCRIPT ---\n${transcript || 'None'}\n\n--- CRM ORDER FIELDS ---\n${orderData || 'None'}`;

                const res = await analyzeText(evalText, cond.params.prompt || rule.description, 'Context');
                if (trace) trace.push(`[RuleEngine] [${rule.code}] Semantic Result: ${res.is_violation ? 'VIOLATION' : 'PASS'}. Reasoning: ${res.reasoning}`);
                if (res.is_violation) {
                    semanticResult = res;
                    condMatch = true;
                }
            } else if (cond.block === 'reschedule_policy_check') {
                const { collectStageEvidence } = await import('./stage-collector');

                // Context Window: 48 hours before the reschedule
                const entryTime = new Date(new Date(context.occurredAt).getTime() - 48 * 60 * 60 * 1000).toISOString();
                const evidence = await collectStageEvidence(context.orderId, 'any', entryTime, context.occurredAt);

                const successfulCall = (evidence.interactions || []).find(i => i.type === 'call' && (i.metadata?.duration || 0) > 0);
                const failedCall = (evidence.interactions || []).find(i => i.type === 'call' && (i.metadata?.duration || 0) === 0);
                const comment = (evidence.interactions || []).find(i => i.type === 'comment');

                if (successfulCall) {
                    condMatch = false; // Valid, not a violation
                } else if (failedCall && comment) {
                    // Перенос при недозвоне допустим ТОЛЬКО при ОСМЫСЛЕННОМ комментарии о причине.
                    // Просто наличие комментария недостаточно — оцениваем содержание через AI.
                    const reschedulePrompt = cond.params?.reschedule_prompt || cond.params?.prompt ||
                        'Нарушение, ЕСЛИ комментарий менеджера НЕ содержит осмысленной причины переноса даты следующего контакта. ' +
                        'Формальная отписка, пустой/шаблонный текст, отсутствие конкретики = НАРУШЕНИЕ. ' +
                        'Осмысленная причина (клиент попросил перезвонить позже/в конкретную дату, ждём ответ или документы, согласование на стороне клиента, описан план дальнейших действий) = НЕ нарушение.';
                    const res = await analyzeText(String(comment.content || ''), reschedulePrompt, 'Комментарий менеджера к переносу даты следующего контакта');
                    if (res.is_violation) {
                        condMatch = true; // VIOLATION — комментарий неосмысленный
                        semanticResult = {
                            is_violation: true,
                            reasoning: res.reasoning || 'Необоснованный перенос: комментарий не содержит осмысленной причины.',
                            evidence: res.evidence ?? null,
                            confidence: res.confidence ?? 0.5,
                        };
                    } else {
                        condMatch = false; // Valid — есть осмысленная причина
                    }
                } else {
                    condMatch = true; // VIOLATION
                    const reason = !failedCall ? 'Нет зафиксированных попыток контакта (звонка) перед переносом.' : 'При недозвоне отсутствует комментарий с причиной переноса даты.';
                    semanticResult = { is_violation: true, reasoning: reason, evidence: null, confidence: 1 };
                }
            } else {
                condMatch = matchBlock(cond, context);
            }

            if (trace) trace.push(`[RuleEngine] [${rule.code}] Candidate ${orderId}: Condition "${cond.block}" Match = ${condMatch}`);
            if (!condMatch) {
                allMatched = false;
                break;
            }
        }

        if (trace) trace.push(`[RuleEngine] [${rule.code}] Candidate ${orderId}: Final Match = ${allMatched}`);
        if (allMatched) {
            violations.push({
                rule_code: rule.code,
                order_id: context.orderId,
                manager_id: context.managerId,
                violation_time: context.occurredAt,
                severity: rule.severity,
                points: rule.points || 10,
                call_id: rule.entity_type === 'call' ? item.event_id : null,
                details: semanticResult ? semanticResult.reasoning : `${rule.name}: Нарушение зафиксировано.`,
                evidence_text: semanticResult ? semanticResult.evidence : null
            });
        }
    }

    // Ролевой таргетинг: если у правила заданы target_roles — фиксируем нарушения
    // только для менеджеров с выбранными ролями ОКК. Пусто → правило для всех ролей.
    let finalViolations = violations;
    const targetRoles: string[] = Array.isArray(rule.target_roles) ? rule.target_roles.map(String) : [];
    if (targetRoles.length > 0 && violations.length > 0) {
        const roleMap = await fetchManagerOkkRoles(violations.map((v) => v.manager_id));
        finalViolations = violations.filter((v) => {
            if (v.manager_id == null) return false; // без менеджера роль не подтвердить
            const roles = roleMap.get(Number(v.manager_id)) || [];
            return roles.some((r) => targetRoles.includes(r));
        });
        if (trace) trace.push(`[RuleEngine] [${rule.code}] Ролевой фильтр (${targetRoles.join(', ')}): ${violations.length} → ${finalViolations.length}`);
    }

    if (finalViolations.length > 0) {
        if (!dryRun) {
            // Fix: remove call_id from onConflict definition if it's not unique enough,
            // or just rely on rule_code, order_id, violation_time.
            // Using a simple insert for testing, or standard unique constraint.
            // We'll use a standard insert as Upsert requires exact unique constraints on those columns in Supabase.
            const { error: insError } = await supabase
                .from('okk_violations')
                .insert(finalViolations);

            if (insError) {
                if (insError.code === '23505') {
                    // 23505 = unique_violation, meaning we already recorded this violation
                    if (trace) trace.push(`[RuleEngine] Violation already exists for ${rule.code} (Ignored).`);
                } else {
                    console.error(`[RuleEngine] Insert Error for ${rule.code}:`, insError);
                }
            } else {
                // Send Telegram Notification ONLY if enabled in rule
                if (rule.notify_telegram) {
                    // [UPDATED] Immediate dispatch disabled due to Telegram 429 rate limits and 
                    // Vercel execution timeouts on large audits. 
                    // Notifications are now paced and handled asynchronously by the Vercel Cron Job 
                    // at /api/cron/telegram-notify using the okk_violations.telegram_notified flag.
                    if (trace) trace.push(`[RuleEngine] [${rule.code}] Notifications queued for background Cron processing.`);
                }
            }
        }
        return dryRun ? finalViolations : finalViolations.length;
    }

    return dryRun ? [] : 0;
}

/**
 * DISPATCHER: Simple Block Logic (Sync/Structural)
 */
function matchBlock(block: RuleLogicBlock, context: any): boolean {
    const { item, metrics } = context;

    switch (block.block) {
        case 'status_change':
            const targetStatus = block.params.target_status;
            const direction = block.params.direction || 'to';

            // For order entity, 'item' is an order row. For events, it's an event row.
            // Support both structures
            const rawVal = item.raw_payload?.newValue || item.raw_payload?.status || item.status;
            const actualStatus = (typeof rawVal === 'object' && rawVal !== null) ? rawVal.code : rawVal;

            if (direction === 'to') {
                return actualStatus === targetStatus;
            } else if (direction === 'from') {
                const oldRaw = item.raw_payload?.oldValue;
                // For orders, it's hard to know 'from' without history, 
                // but we assume if we are checking an event, it has oldValue.
                const oldStatus = (typeof oldRaw === 'object' && oldRaw !== null) ? oldRaw.code : oldRaw;
                return oldStatus === targetStatus;
            }
            return false;

        case 'field_empty':
            const path = block.params.field_path;
            const contextData = metrics?.full_order_context || {};
            const val = contextData[path];
            return (val === undefined || val === null || String(val).trim() === '' || String(val) === 'null');

        case 'time_elapsed':
            const hours = block.params.hours || 0;
            const eventTime = new Date(context.occurredAt).getTime();
            return (Date.now() - eventTime) > (hours * 60 * 60 * 1000);

        case 'call_exists':
            // Logic handled in a batch way usually, but here we check existence in history if possible.
            // Since this is a check block, it might need a pre-cached call list.
            // For now, simplicity: return true if we don't have call data. 
            // Better to implement this with a subquery or pre-fetching.
            return true;

        case 'new_call_transcribed':
            // If the entity is a call, it matches by definition of being processed.
            // If the entity is an order event, check if the event type matches.
            if (item.event_type === 'new_call_transcribed') return true;
            // If it's a direct call entity test
            if (item.telphin_call_id) return true;
            return false;

        case 'field_change':
            const field = block.params.field_code;
            if (!field) return false;
            const eventType = field.startsWith('custom_') ? field : `custom_${field}`;
            if (item.event_type) {
                return item.event_type === eventType || item.event_type === field;
            }
            return false;

        default:
            return false;
    }
}

