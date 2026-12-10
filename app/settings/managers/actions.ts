'use server';

import { supabase } from '@/utils/supabase';
import { revalidatePath } from 'next/cache';
import { resolveManagerRoles, setManagerRoleChoice } from '@/lib/salary/roles';
import { returnManagerOrders, takeoverEveryone, takeoverEveryonePreview, takeoverManagerOrders, takeoverPreview } from '@/lib/own-crm/takeover';

// ── Реестр ЗП: участие (пофамильно) + роль из групп RetailCRM ────────────────

/** Для каждого менеджера: участвует ли в ЗП + роль (кандидаты из групп, итог). */
export async function getSalaryRoster() {
    const asOf = new Date().toISOString().slice(0, 10);
    const roles = await resolveManagerRoles(asOf);
    const { data: parts } = await supabase.from('salary_participant').select('manager_id');
    const partSet = new Set((parts || []).map((r: any) => Number(r.manager_id)));
    const { data: schemes } = await supabase.from('salary_scheme').select('code,name');
    const nameByCode = new Map((schemes || []).map((s: any) => [s.code, s.name]));
    return roles.map((r) => ({
        managerId: r.managerId,
        inSalary: partSet.has(r.managerId),
        candidates: r.candidates.map((c) => ({ code: c, name: (nameByCode.get(c) as string) || c })),
        resolved: r.resolved,
        resolvedName: r.resolved ? ((nameByCode.get(r.resolved) as string) || r.resolved) : null,
        needsChoice: r.needsChoice,
    }));
}

/** Сохраняет участников ЗП (полная замена) + выбор роли для конфликтных. */
export async function saveSalaryRoster(participantIds: number[], choices: { managerId: number; schemeCode: string }[]) {
    try {
        const { error: delErr } = await supabase.from('salary_participant').delete().neq('manager_id', 0);
        if (delErr) {
            const missing = delErr.code === '42P01' || (delErr.message || '').includes('does not exist') || (delErr.message || '').includes('schema cache');
            if (missing) return { success: false, errorType: 'TABLE_MISSING' };
            throw delErr;
        }
        if (participantIds.length > 0) {
            const { error } = await supabase.from('salary_participant').insert(participantIds.map((id) => ({ manager_id: id, created_by: 'ui' })));
            if (error) throw error;
        }
        const asOf = new Date().toISOString().slice(0, 10);
        for (const c of choices) {
            if (c.schemeCode) await setManagerRoleChoice({ managerId: c.managerId, schemeCode: c.schemeCode, effectiveFrom: asOf, actor: 'ui' });
        }
        revalidatePath('/settings/managers');
        revalidatePath('/salary');
        return { success: true };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/** Сохраняет добавочные (внутренние номера Телфина) для AI-секретаря. Пустое значение очищает поле. */
export async function saveManagerExtensions(items: { managerId: number; extension: string }[]) {
    try {
        for (const { managerId, extension } of items) {
            const value = (extension || '').trim() || null;
            const { error } = await supabase.from('managers').update({ telphin_extension: value }).eq('id', managerId);
            if (error) {
                const missing = error.code === '42703' || (error.message || '').includes('telphin_extension') || (error.message || '').includes('schema cache');
                if (missing) return { success: false, errorType: 'COLUMN_MISSING' as const };
                throw error;
            }
        }
        revalidatePath('/settings/managers');
        return { success: true };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * На кого можно переводить входящий звонок (ОП, Лариса, Катя — решение владельца
 * 13.10.2026). Храним пофамильно настройкой: списка в коде быть не должно.
 */
export async function saveCallTransferTargets(items: { managerId: number; accepts: boolean }[]) {
    try {
        for (const { managerId, accepts } of items) {
            const { error } = await supabase.from('managers').update({ accepts_call_transfer: accepts }).eq('id', managerId);
            if (error) {
                const missing = error.code === '42703'
                    || (error.message || '').includes('accepts_call_transfer')
                    || (error.message || '').includes('schema cache');
                if (missing) return { success: false, errorType: 'COLUMN_MISSING' as const };
                throw error;
            }
        }
        revalidatePath('/settings/managers');
        return { success: true };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/** Формат работы менеджера: «по Моему дню» или «по Списку заказов» (владелец 10.12.2026). */
export async function saveWorkModes(items: { managerId: number; mode: string }[]) {
    try {
        for (const { managerId, mode } of items) {
            const value = mode === 'my_day' ? 'my_day' : 'orders_list';
            const { error } = await supabase.from('managers').update({ work_mode: value }).eq('id', managerId);
            if (error) {
                const missing = error.code === '42703' || (error.message || '').includes('work_mode');
                if (missing) return { success: false, errorType: 'COLUMN_MISSING' as const };
                throw error;
            }
        }
        revalidatePath('/settings/managers');
        return { success: true };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Кто работает в нашей CRM.
 *
 * Включение — это переезд: менеджер работает только у нас, и его заказы
 * RetailCRM тоже становятся нашими (решение владельца 01.10.2026). Поэтому
 * вместе с флагом забираем все его заказы: иначе он работал бы в двух системах,
 * а заявки живут месяцами и годами.
 *
 * Выключение флага возвращает заказы под RetailCRM: синхронизация снова начнёт
 * их обновлять. Наработанное у нас за это время при этом затрётся снимком из
 * RetailCRM — правки наружу не уходили (см. TAKEOVER_ROLLBACK_NOTE).
 */
export async function saveOwnCrmManagers(items: { managerId: number; ownCrm: boolean }[]) {
    try {
        const taken: Array<{ managerId: number; orders: number }> = [];

        for (const { managerId, ownCrm } of items) {
            const { error } = await supabase.from('managers').update({ own_crm: ownCrm }).eq('id', managerId);
            if (error) {
                const missing = error.code === '42703' || (error.message || '').includes('own_crm');
                if (missing) return { success: false, errorType: 'COLUMN_MISSING' as const };
                throw error;
            }

            if (ownCrm) {
                const result = await takeoverManagerOrders(managerId);
                taken.push({ managerId, orders: result.taken });
            } else {
                const returned = await returnManagerOrders(managerId);
                taken.push({ managerId, orders: -returned });
            }
        }

        revalidatePath('/settings/managers');
        revalidatePath('/orders');
        return { success: true, taken };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/** Сколько заказов заберёт переезд — спрашиваем до того, как нажали. */
export async function previewOwnCrmTakeover(managerId: number) {
    return takeoverPreview(managerId);
}

/**
 * Переезд всего отдела одним действием (решение владельца 02.10.2026:
 * 04.10.2026 включаем свою CRM всем сотрудникам).
 */
export async function previewStaffTakeover() {
    try {
        return { success: true as const, rows: await takeoverEveryonePreview() };
    } catch (e: any) {
        return { success: false as const, error: e.message };
    }
}

export async function runStaffTakeover() {
    try {
        const result = await takeoverEveryone();
        revalidatePath('/settings/managers');
        revalidatePath('/orders');
        return { success: true as const, ...result };
    } catch (e: any) {
        return { success: false as const, error: e.message };
    }
}

function sanitizeLoginCandidate(value: string | null | undefined) {
    return (value || '')
        .trim()
        .toLowerCase()
        .replace(/^@+/, '')
        .replace(/[^a-z0-9._-]+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '');
}

async function ensureOkkAccountsForManagers(controlledIds: number[]) {
    if (controlledIds.length === 0) {
        return { created: [] as string[], skipped: [] as string[] };
    }

    const { data: managers, error: managersError } = await supabase
        .from('managers')
        .select('id, first_name, last_name, email, raw_data')
        .in('id', controlledIds);

    if (managersError) {
        throw managersError;
    }

    const { data: existingUsers, error: usersError } = await supabase
        .from('users')
        .select('id, username, retail_crm_manager_id')
        .in('retail_crm_manager_id', controlledIds);

    if (usersError) {
        throw usersError;
    }

    const existingByManagerId = new Map<number, { id: string; username: string }>();
    const occupiedLogins = new Set<string>();

    for (const user of existingUsers || []) {
        if (user.username) occupiedLogins.add(String(user.username).toLowerCase());
        if (typeof user.retail_crm_manager_id === 'number') {
            existingByManagerId.set(user.retail_crm_manager_id, { id: user.id, username: user.username });
        }
    }

    const inserts: Array<{
        username: string;
        password_hash: string;
        role: 'manager';
        retail_crm_manager_id: number;
        first_name: string | null;
        last_name: string | null;
    }> = [];
    const created: string[] = [];
    const skipped: string[] = [];

    for (const manager of managers || []) {
        if (existingByManagerId.has(manager.id)) {
            skipped.push(existingByManagerId.get(manager.id)?.username || `manager_${manager.id}`);
            continue;
        }

        const telegramUsername = sanitizeLoginCandidate(manager.raw_data?.telegram_username);
        const emailLocalPart = sanitizeLoginCandidate(typeof manager.email === 'string' ? manager.email.split('@')[0] : '');
        const nameBased = sanitizeLoginCandidate([manager.first_name, manager.last_name].filter(Boolean).join('.'));

        let username = telegramUsername || emailLocalPart || nameBased || `manager_${manager.id}`;
        if (occupiedLogins.has(username)) {
            username = `${username}_${manager.id}`;
        }
        if (occupiedLogins.has(username)) {
            username = `manager_${manager.id}`;
        }

        occupiedLogins.add(username);
        created.push(username);
        inserts.push({
            username,
            password_hash: username,
            role: 'manager',
            retail_crm_manager_id: manager.id,
            first_name: manager.first_name || null,
            last_name: manager.last_name || null,
        });
    }

    if (inserts.length > 0) {
        const { error: insertError } = await supabase
            .from('users')
            .insert(inserts);

        if (insertError) {
            throw insertError;
        }
    }

    return { created, skipped };
}

export async function saveManagerSettings(controlledIds: number[]) {
    try {
        // 1. Delete all existing settings to perform a clean sync
        const { error: deleteError } = await supabase
            .from('manager_settings')
            .delete()
            .neq('id', 0); // Hack to delete all records

        if (deleteError) {
            console.error('[ManagerSettings] Delete Error:', deleteError);
            // Check for missing relation (table not found) or schema cache issues
            const isMissingTable =
                deleteError.code === '42P01' ||
                deleteError.code === 'PGRST116' ||
                deleteError.message.includes('relation "manager_settings" does not exist') ||
                deleteError.message.includes('schema cache');

            if (isMissingTable) {
                return { success: false, errorType: 'TABLE_MISSING' };
            }
            throw deleteError;
        }

        // 2. Insert new controlled IDs
        if (controlledIds.length > 0) {
            const { error: insertError } = await supabase
                .from('manager_settings')
                .insert(controlledIds.map(id => ({ id, is_controlled: true })));

            if (insertError) {
                console.error('[ManagerSettings] Insert Error:', insertError);
                throw insertError;
            }
        }

        const provisioning = await ensureOkkAccountsForManagers(controlledIds);

        revalidatePath('/settings/managers');
        revalidatePath('/analytics/violations');
        revalidatePath('/efficiency');
        revalidatePath('/settings/profile');

        return {
            success: true,
            createdAccounts: provisioning.created,
            skippedAccounts: provisioning.skipped,
        };
    } catch (e: any) {
        console.error('[ManagerSettings] General Save Exception:', e);
        return { success: false, error: e.message };
    }
}
