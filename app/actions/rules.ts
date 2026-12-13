
'use server'

import { cookies } from 'next/headers';
import { supabase } from '@/utils/supabase';
import { revalidatePath } from 'next/cache';
import { getSession } from '@/lib/auth';
import { hasAnyRole } from '@/lib/rbac';

async function ensureAdminAccess() {
    const session = await getSession();
    if (!hasAnyRole(session, ['admin'])) {
        throw new Error('Forbidden');
    }
}

export async function getRules() {
    await ensureAdminAccess();

    const { data, error } = await supabase
        .from('okk_rules')
        .select('*')
        .order('name');

    if (error) {
        console.error('Error fetching rules:', error);
        return [];
    }
    return data;
}

/** Справочник ролей = группы пользователей RetailCRM (имена строго из CRM). */
export async function listRoleGroups() {
    await ensureAdminAccess();
    // Правила ОКК пока сверяют роль с группами RetailCRM (lib/rule-engine.ts) —
    // это отдельная отвязка. Зарплата от групп RetailCRM уже отвязана.
    try {
        const { data, error } = await supabase
            .from('retailcrm_dictionaries')
            .select('item_code,item_name')
            .eq('entity_type', 'userGroup')
            .order('item_name', { ascending: true });
        if (error) throw error;
        return ((data as any[]) ?? []).map((r) => ({ code: r.item_code as string, name: r.item_name as string }));
    } catch (e) {
        console.error('Error fetching role groups:', e);
        return [];
    }
}

export async function getRuleStats() {
    await ensureAdminAccess();

    const { data, error } = await supabase
        .from('okk_violations')
        .select('rule_code');

    if (error) {
        console.error('Error fetching rule stats:', error);
        return {};
    }

    // Count violations per rule
    const stats: Record<string, number> = {};
    data?.forEach((v: any) => {
        if (v.rule_code) {
            stats[v.rule_code] = (stats[v.rule_code] || 0) + 1;
        }
    });

    return stats;
}

export async function updateRuleStatus(code: string, isActive: boolean) {
    await ensureAdminAccess();

    const { error } = await supabase
        .from('okk_rules')
        .update({ is_active: isActive })
        .eq('code', code);

    if (error) throw new Error(error.message);
    revalidatePath('/settings/rules');
}

export async function updateRuleParams(code: string, params: any) {
    await ensureAdminAccess();

    const { error } = await supabase
        .from('okk_rules')
        .update({ parameters: params })
        .eq('code', code);

    if (error) throw new Error(error.message);
    revalidatePath('/settings/rules');
}

export async function getViolations(limit = 100) {
    await ensureAdminAccess();

    const { data, error } = await supabase
        .from('okk_violations')
        .select(`
            id,
            violation_time,
            details,
            evidence_text,
            severity,
            points,
            rule_code,
            status,
            controller_comment,
            checklist_result,
            okk_rules(name),
            managers(first_name, last_name, email),
            call_id,
            order_id,
            orders(status, totalsumm, number)
            `)
        .order('violation_time', { ascending: false })
        .limit(limit);

    if (error) {
        console.error('Error fetching violations:', error);
        return [];
    }
    return data;
}

export async function getCallTranscript(eventId: string) {
    await ensureAdminAccess();

    const { data, error } = await supabase
        .from('raw_telphin_calls')
        .select('transcript')
        .eq('event_id', eventId)
        .single();

    if (error) {
        console.error('Error fetching transcript:', error);
        return null;
    }
    return data?.transcript || null;
}

export async function createRule(ruleData: any, historyDays = 0) {
    await ensureAdminAccess();

    // 1. If history requested, set initial status in parameters
    const initialParams = ruleData.parameters || {};
    if (historyDays > 0) {
        initialParams.audit_status = 'running';
        initialParams.audit_days = historyDays;
    }

    const { error, data } = await supabase
        .from('okk_rules')
        .insert([{ ...ruleData, parameters: initialParams }])
        .select()
        .single();

    if (error) throw new Error(error.message);

    // 2. If history check requested, trigger background audit
    if (historyDays > 0 && data) {
        const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://okk-riteil-crm-aqwq.vercel.app'; // Fallback to current prod URL if env missing
        const cookieHeader = cookies().toString();
        fetch(`${baseUrl}/api/rules/audit-history`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(cookieHeader ? { cookie: cookieHeader } : {}),
            },
            body: JSON.stringify({
                ruleId: data.code, // IMPORTANT: Use string code, not numeric id
                days: historyDays
            })
        }).catch(err => console.error('Failed to trigger background audit:', err));
    }

    revalidatePath('/settings/rules');
}

export async function deleteRule(code: string) {
    await ensureAdminAccess();

    const { error } = await supabase
        .from('okk_rules')
        .delete()
        .eq('code', code);

    if (error) throw new Error(error.message);
    revalidatePath('/settings/rules');
}
