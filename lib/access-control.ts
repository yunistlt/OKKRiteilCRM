import type { AppRole } from '@/lib/auth';

export type AccessDataScope = 'own' | 'team' | 'all';
export type AccessEditScope = 'own' | 'team' | 'all';

export type RoleCapabilityProfile = {
    role: AppRole;
    dataScope: AccessDataScope;
    editScope: AccessEditScope;
    canViewAnalytics: boolean;
    canViewAudit: boolean;
    canViewSalary: boolean;
    canViewSettings: boolean;
    canManageUsers: boolean;
    canRunBulkOperations: boolean;
};

export const ROLE_DISPLAY_ORDER: AppRole[] = ['admin', 'manager', 'client_dev', 'okk', 'rop', 'logistics', 'logistics_view', 'jurist', 'buhgalter', 'demo'];

export const ROLE_LABELS: Record<AppRole, string> = {
    admin: 'Админ',
    manager: 'Менеджер ОП',
    client_dev: 'Менеджер по развитию клиентов',
    okk: 'Контролёр ОКК',
    rop: 'РОП',
    logistics: 'Логистика и закупки',
    logistics_view: 'Логистика: только просмотр',
    jurist: 'Юрист',
    buhgalter: 'Бухгалтер',
    demo: 'ДЕМО',
};

/** Справочник ролей ОКК (код + название) — для выбора роли в правилах и зарплате. */
export function listOkkRoles(): { code: AppRole; name: string }[] {
    return ROLE_DISPLAY_ORDER.map((code) => ({ code, name: ROLE_LABELS[code] }));
}

export const DATA_SCOPE_LABELS: Record<AccessDataScope, string> = {
    own: 'Только свои',
    team: 'Своя команда',
    all: 'Все данные',
};

export const EDIT_SCOPE_LABELS: Record<AccessEditScope, string> = {
    own: 'Только своё',
    team: 'Своя команда',
    all: 'Полное редактирование',
};

export const DEFAULT_ROLE_CAPABILITIES: RoleCapabilityProfile[] = [
    {
        role: 'admin',
        dataScope: 'all',
        editScope: 'all',
        canViewAnalytics: true,
        canViewAudit: true,
        canViewSalary: true,
        canViewSettings: true,
        canManageUsers: true,
        canRunBulkOperations: true,
    },
    {
        role: 'manager',
        dataScope: 'own',
        editScope: 'own',
        canViewAnalytics: false,
        canViewAudit: false,
        canViewSalary: false,
        canViewSettings: false,
        canManageUsers: false,
        canRunBulkOperations: false,
    },
    {
        // Менеджер по развитию клиентов: те же права, что у менеджера ОП, на
        // своих клиентов, заказы, звонки и письма; новые заявки ему не
        // назначаются (решение владельца 13.12.2026, lib/sales-roles.ts).
        role: 'client_dev',
        dataScope: 'own',
        editScope: 'own',
        canViewAnalytics: false,
        canViewAudit: false,
        canViewSalary: false,
        canViewSettings: false,
        canManageUsers: false,
        canRunBulkOperations: false,
    },
    {
        // Логистика и закупки: вся работа по заказам, но без денег людей
        // (решение владельца 05.10.2026).
        role: 'logistics',
        dataScope: 'all',
        editScope: 'all',
        canViewAnalytics: false,
        canViewAudit: false,
        canViewSalary: false,
        canViewSettings: false,
        canManageUsers: false,
        canRunBulkOperations: false,
    },
    {
        // Кладовщик: видит ту же работу по заказам, но ничего не меняет.
        role: 'logistics_view',
        dataScope: 'all',
        editScope: 'own',
        canViewAnalytics: false,
        canViewAudit: false,
        canViewSalary: false,
        canViewSettings: false,
        canManageUsers: false,
        canRunBulkOperations: false,
    },
    {
        role: 'okk',
        dataScope: 'all',
        editScope: 'team',
        canViewAnalytics: true,
        canViewAudit: true,
        canViewSalary: false,
        canViewSettings: false,
        canManageUsers: false,
        canRunBulkOperations: false,
    },
    {
        // Юрист видит свой контур и ничего больше: ни зарплат, ни настроек,
        // ни управления людьми. Аудит нужен — по документам он и работает.
        role: 'jurist',
        dataScope: 'all',
        editScope: 'team',
        canViewAnalytics: false,
        canViewAudit: true,
        canViewSalary: false,
        canViewSettings: false,
        canManageUsers: false,
        canRunBulkOperations: false,
    },
    {
        role: 'rop',
        dataScope: 'team',
        editScope: 'team',
        canViewAnalytics: true,
        canViewAudit: true,
        canViewSalary: true,
        canViewSettings: false,
        canManageUsers: false,
        canRunBulkOperations: true,
    },
    {
        role: 'demo',
        dataScope: 'own',
        editScope: 'own',
        canViewAnalytics: false,
        canViewAudit: false,
        canViewSalary: false,
        canViewSettings: false,
        canManageUsers: false,
        canRunBulkOperations: false,
    },
];

export function normalizeDataScope(value: unknown): AccessDataScope {
    return value === 'own' || value === 'team' || value === 'all' ? value : 'own';
}

export function normalizeEditScope(value: unknown): AccessEditScope {
    return value === 'own' || value === 'team' || value === 'all' ? value : 'own';
}

export function normalizeRoleCapabilityProfile(input: Partial<RoleCapabilityProfile> & { role: AppRole }): RoleCapabilityProfile {
    const fallback = DEFAULT_ROLE_CAPABILITIES.find((item) => item.role === input.role)!;

    return {
        role: input.role,
        dataScope: normalizeDataScope(input.dataScope ?? fallback.dataScope),
        editScope: normalizeEditScope(input.editScope ?? fallback.editScope),
        canViewAnalytics: typeof input.canViewAnalytics === 'boolean' ? input.canViewAnalytics : fallback.canViewAnalytics,
        canViewAudit: typeof input.canViewAudit === 'boolean' ? input.canViewAudit : fallback.canViewAudit,
        canViewSalary: typeof input.canViewSalary === 'boolean' ? input.canViewSalary : fallback.canViewSalary,
        canViewSettings: typeof input.canViewSettings === 'boolean' ? input.canViewSettings : fallback.canViewSettings,
        canManageUsers: typeof input.canManageUsers === 'boolean' ? input.canManageUsers : fallback.canManageUsers,
        canRunBulkOperations: typeof input.canRunBulkOperations === 'boolean' ? input.canRunBulkOperations : fallback.canRunBulkOperations,
    };
}

export function getRoleCapability(role: AppRole | null | undefined, capabilities: RoleCapabilityProfile[]): RoleCapabilityProfile {
    if (!role) {
        return DEFAULT_ROLE_CAPABILITIES.find((item) => item.role === 'manager')!;
    }

    return capabilities.find((item) => item.role === role) || DEFAULT_ROLE_CAPABILITIES.find((item) => item.role === role)!;
}