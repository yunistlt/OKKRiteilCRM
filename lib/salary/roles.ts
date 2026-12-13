import { supabase } from '@/utils/supabase';
import { ROLE_DISPLAY_ORDER, ROLE_LABELS } from '@/lib/access-control';

// ============================================================================
// Роль (схема ЗП) менеджера — только из НАШЕГО реестра salary_manager_comp.
//
// История: до 06.10.2026 схема бралась из группы пользователя в RetailCRM,
// потом группа осталась запасным путём. 13.12.2026 владелец: «мы с ритейлом не
// связаны, у нас есть свои роли в ОКК» — группы RetailCRM убраны совсем:
//   • роль менеджера = последняя запись в salary_manager_comp на дату;
//   • нет записи → не в реестре ЗП (назначают в «Реестре ОП» или в «Менеджерах»);
//   • новую роль в конструкторе выбирают из ролей ОКК (lib/access-control).
// ============================================================================

export interface SchemeOption {
    code: string;
    name: string;
}

export interface ManagerRole {
    managerId: number;
    name: string;
    active: boolean;
    resolved: string | null; // схема из реестра на дату, иначе null
}

/** Действующие на дату схемы менеджеров (без архивных и инженерных) — варианты роли. */
export async function listManagerSchemeOptions(asOf: string): Promise<SchemeOption[]> {
    const { data, error } = await supabase
        .from('salary_scheme')
        .select('code,name,effective_from,participant_kind,archived_at')
        .lte('effective_from', asOf)
        .order('effective_from', { ascending: false });
    if (error) throw error;
    const seen = new Map<string, SchemeOption>();
    for (const r of (data as any[]) ?? []) {
        const code = String(r.code);
        if (seen.has(code)) continue; // берём последнюю версию
        if (r.archived_at || (r.participant_kind ?? 'manager') !== 'manager') { seen.set(code, null as any); continue; }
        seen.set(code, { code, name: r.name ?? code });
    }
    return Array.from(seen.values()).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}

/** Роли всех менеджеров на дату asOf — из нашего реестра. */
export async function resolveManagerRoles(asOf: string): Promise<ManagerRole[]> {
    const { data: mgrs, error: mErr } = await supabase
        .from('managers')
        .select('id,first_name,last_name,active');
    if (mErr) throw mErr;

    const { data: compRows, error: cErr } = await supabase
        .from('salary_manager_comp')
        .select('manager_id,scheme_code,effective_from')
        .lte('effective_from', asOf)
        .order('effective_from', { ascending: false });
    if (cErr) throw cErr;
    const latest = new Map<number, string | null>();
    for (const r of (compRows as any[]) ?? []) {
        const mid = Number(r.manager_id);
        if (!latest.has(mid)) latest.set(mid, r.scheme_code ?? null);
    }

    return ((mgrs as any[]) ?? []).map((m) => ({
        managerId: Number(m.id),
        name: `${m.last_name ?? ''} ${m.first_name ?? ''}`.trim() || `#${m.id}`,
        active: !!m.active,
        resolved: latest.get(Number(m.id)) ?? null,
    }));
}

/** Назначает менеджеру схему (роль) с даты. */
export async function setManagerRoleChoice(params: {
    managerId: number;
    schemeCode: string;
    effectiveFrom: string;
    actor: string | null;
}): Promise<void> {
    const { managerId, schemeCode, effectiveFrom, actor } = params;
    const { error } = await supabase
        .from('salary_manager_comp')
        .upsert({ manager_id: managerId, scheme_code: schemeCode, effective_from: effectiveFrom, created_by: actor }, { onConflict: 'manager_id,effective_from' });
    if (error) throw error;
}

/** Справочник ролей ОКК — из него создают новую роль в конструкторе зарплаты. */
export function listOkkRoles(): { code: string; name: string }[] {
    return ROLE_DISPLAY_ORDER.map((code) => ({ code, name: ROLE_LABELS[code] }));
}
