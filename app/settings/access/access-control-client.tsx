'use client';

import { useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import type { AppRole } from '@/lib/auth';
import type { RouteRule } from '@/lib/rbac';
import { APP_ROLES } from '@/lib/rbac';
import { DATA_SCOPE_LABELS, DEFAULT_ROLE_CAPABILITIES, EDIT_SCOPE_LABELS, ROLE_DISPLAY_ORDER, ROLE_LABELS, RoleCapabilityProfile } from '@/lib/access-control';
import { AccessAccount, AccessInvitation, AccessManagerOption, createAccessAccount, createAccessInvitation, deleteAccessAccount, revokeAccessInvitation, saveRoleCapabilities, saveRoutePermissions, updateAccessAccount } from './actions';

import { isSalesManagerRole } from '@/lib/sales-roles';
const ACCOUNT_SOURCE_LABELS = {
    profile: 'Основной аккаунт',
    legacy: 'Локальный аккаунт',
} as const;

type Props = {
    initialAccounts: AccessAccount[];
    initialManagers: AccessManagerOption[];
    initialRouteRules: RouteRule[];
    routeRulesTableReady: boolean;
    initialRoleCapabilities: RoleCapabilityProfile[];
    roleCapabilitiesTableReady: boolean;
    initialInvitations: AccessInvitation[];
    invitationsTableReady: boolean;
};

export default function AccessControlClient({ initialAccounts, initialManagers, initialRouteRules, routeRulesTableReady, initialRoleCapabilities, roleCapabilitiesTableReady, initialInvitations, invitationsTableReady }: Props) {
    const router = useRouter();
    const [isPending, startTransition] = useTransition();
    const [accounts, setAccounts] = useState(initialAccounts);
    const [routeRules, setRouteRules] = useState(initialRouteRules);
    const [roleCapabilities, setRoleCapabilities] = useState(initialRoleCapabilities);
    const [search, setSearch] = useState('');
    /**
     * Две подстраницы, как в RetailCRM: список людей и отдельно права.
     * Раньше всё лежало на одном полотне, и чтобы найти человека, приходилось
     * прокручивать матрицу прав (просьба владельца 04.10.2026).
     */
    const [tab, setTab] = useState<'users' | 'rights'>('users');
    /** Открытая карточка пользователя: ключ «источник:идентификатор». */
    const [openAccount, setOpenAccount] = useState<string | null>(null);
    /** Окно создания аккаунта. */
    const [createOpen, setCreateOpen] = useState(false);
    const [message, setMessage] = useState('');
    const [showSqlGuide, setShowSqlGuide] = useState(!routeRulesTableReady || !roleCapabilitiesTableReady || !invitationsTableReady);
    const [invitations, setInvitations] = useState(initialInvitations);
    const [copiedToken, setCopiedToken] = useState('');
    const [newAccount, setNewAccount] = useState({
        accountType: 'legacy' as 'profile' | 'legacy',
        email: '',
        username: '',
        password: '',
        first_name: '',
        last_name: '',
        role: 'manager' as AppRole,
        retail_crm_manager_id: '',
    });

    const filteredAccounts = useMemo(() => {
        const needle = search.trim().toLowerCase();
        if (!needle) return accounts;
        return accounts.filter((account) => {
            const fullName = `${account.first_name || ''} ${account.last_name || ''}`.trim().toLowerCase();
            const username = (account.username || '').toLowerCase();
            const email = (account.email || '').toLowerCase();
            return fullName.includes(needle) || username.includes(needle) || email.includes(needle) || account.role.includes(needle);
        });
    }, [accounts, search]);

    const groupedRules = useMemo(() => {
        return routeRules.reduce<Record<string, RouteRule[]>>((acc, rule) => {
            const key = rule.category || 'Доступ';
            if (!acc[key]) acc[key] = [];
            acc[key].push(rule);
            return acc;
        }, {});
    }, [routeRules]);

    const orderedRoleCapabilities = useMemo(() => {
        const map = new Map(roleCapabilities.map((item) => [item.role, item]));
        return ROLE_DISPLAY_ORDER.map((role) => map.get(role) || DEFAULT_ROLE_CAPABILITIES.find((item) => item.role === role)!).filter(Boolean);
    }, [roleCapabilities]);

    const handleAccountField = (id: string, source: 'profile' | 'legacy', field: keyof AccessAccount, value: string | number | null) => {
        setAccounts((current) => current.map((account) => {
            if (account.id !== id || account.source !== source) return account;
            return { ...account, [field]: value };
        }));
    };

    const handleSaveAccount = (account: AccessAccount) => {
        setMessage('');
        startTransition(async () => {
            const result = await updateAccessAccount({
                id: account.id,
                source: account.source,
                email: account.email,
                username: account.username,
                password: account.password,
                first_name: account.first_name,
                last_name: account.last_name,
                role: account.role,
                retail_crm_manager_id: account.retail_crm_manager_id,
            });

            if (!result.success) {
                setMessage(result.message || 'Не удалось сохранить аккаунт.');
                return;
            }

            setAccounts((current) => current.map((item) => (
                item.id === account.id && item.source === account.source
                    ? { ...item, password: '' }
                    : item
            )));
            setMessage(result.message || `Права аккаунта ${account.username || account.email || account.id} сохранены.`);
            router.refresh();
        });
    };

    const handleDeleteAccount = (account: AccessAccount) => {
        const label = account.username || account.email || 'аккаунт';
        if (!window.confirm(`Удалить аккаунт «${label}»? Это действие необратимо.`)) return;
        setMessage('');
        startTransition(async () => {
            const result = await deleteAccessAccount({ id: account.id, source: account.source });
            if (!result.success) {
                setMessage(result.message || 'Не удалось удалить аккаунт.');
                return;
            }
            setAccounts((current) => current.filter((item) => !(item.id === account.id && item.source === account.source)));
            setMessage(result.message || `Аккаунт ${label} удалён.`);
            router.refresh();
        });
    };

    const handleCreateAccount = () => {
        setMessage('');
        startTransition(async () => {
            const result = await createAccessAccount({
                ...newAccount,
                retail_crm_manager_id: newAccount.retail_crm_manager_id ? Number(newAccount.retail_crm_manager_id) : null,
            });

            if (!result.success) {
                setMessage(result.message || 'Не удалось создать аккаунт.');
                return;
            }

            setMessage(result.message || 'Новый аккаунт создан.');
            // Создали — окно закрываем, человек видит нового в таблице.
            setCreateOpen(false);
            setNewAccount({ accountType: 'legacy', email: '', username: '', password: '', first_name: '', last_name: '', role: 'manager', retail_crm_manager_id: '' });
            router.refresh();
        });
    };

    const getRelatedApiPrefixes = (prefix: string): string[] => {
        if (prefix === '/okk') return ['/api/okk', '/api/okk/consultant/logs'];
        if (prefix === '/okk/lead-catcher') return ['/api/lead-catcher'];
        if (prefix === '/analytics') return ['/api/analysis'];
        if (prefix === '/legal') return ['/api/legal'];
        if (prefix === '/settings/managers') return ['/api/managers', '/api/sync/managers'];
        if (prefix === '/settings/statuses') return ['/api/statuses', '/api/dict/statuses'];
        if (prefix === '/settings/status') return ['/api/settings/system-status'];
        if (prefix === '/settings/rules') return ['/api/rules'];
        if (prefix === '/settings/ai-tools') return ['/api/settings/ai-tools'];
        if (prefix === '/settings/ai') return ['/api/settings/prompts'];
        if (prefix === '/settings/ai/training-examples') return ['/api/settings/training-examples'];
        if (prefix === '/settings/access') return ['/api/settings/access'];
        if (prefix === '/settings') return ['/api/settings'];
        return [];
    };

    const handleRouteRoleToggle = (prefix: string, role: AppRole) => {
        const related = getRelatedApiPrefixes(prefix);
        setRouteRules((current) => {
            const ruleToToggle = current.find((r) => r.prefix === prefix);
            if (!ruleToToggle) return current;
            
            const willHaveRole = !ruleToToggle.allowed.includes(role);
            
            return current.map((rule) => {
                if (rule.prefix === prefix || related.includes(rule.prefix)) {
                    const hasRole = rule.allowed.includes(role);
                    if (willHaveRole && !hasRole) {
                        return { ...rule, allowed: [...rule.allowed, role] };
                    } else if (!willHaveRole && hasRole) {
                        return { ...rule, allowed: rule.allowed.filter((item) => item !== role) };
                    }
                }
                return rule;
            });
        });
    };

    const handleRoleCapabilityField = <K extends keyof RoleCapabilityProfile>(role: AppRole, field: K, value: RoleCapabilityProfile[K]) => {
        setRoleCapabilities((current) => current.map((item) => item.role === role ? { ...item, [field]: value } : item));
    };

    const handleSaveRoleCapabilities = () => {
        setMessage('');
        startTransition(async () => {
            const result = await saveRoleCapabilities(roleCapabilities);

            if (!result.success) {
                if (result.errorType === 'TABLE_MISSING') {
                    setShowSqlGuide(true);
                }
                setMessage(result.message || 'Не удалось сохранить бизнес-права ролей.');
                return;
            }

            setMessage(result.message || 'Бизнес-права ролей сохранены.');
            router.refresh();
        });
    };

    const handleSaveRouteRules = () => {
        setMessage('');
        startTransition(async () => {
            const result = await saveRoutePermissions(routeRules.map((rule) => ({ prefix: rule.prefix, allowed: rule.allowed })));

            if (!result.success) {
                if (result.errorType === 'TABLE_MISSING') {
                    setShowSqlGuide(true);
                }
                setMessage(result.message || 'Не удалось сохранить матрицу прав.');
                return;
            }

            setMessage(result.message || 'Матрица прав сохранена.');
            router.refresh();
        });
    };

    const buildInviteLink = (token: string) => {
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        return `${origin}/invite/${token}`;
    };

    const accountKey = (account: AccessAccount) => `${account.source}:${account.id}`;

    const invitationsForAccount = (account: AccessAccount) =>
        invitations.filter((item) => !item.revoked && item.created_by === accountKey(account));

    const handleCreateInvitationForAccount = (account: AccessAccount) => {
        setMessage('');
        startTransition(async () => {
            const result = await createAccessInvitation({
                role: account.role,
                retail_crm_manager_id: account.retail_crm_manager_id,
                first_name: account.first_name,
                last_name: account.last_name,
                created_by: accountKey(account),
            });

            if (!result.success || !result.invitation) {
                if (result.errorType === 'TABLE_MISSING') setShowSqlGuide(true);
                setMessage(result.message || 'Не удалось создать ссылку-приглашение.');
                return;
            }

            setInvitations((current) => [result.invitation!, ...current]);
            setMessage(result.message || 'Ссылка-приглашение создана.');
            void handleCopyInviteLink(result.invitation!.token);
        });
    };

    const handleRevokeInvitation = (id: string) => {
        setMessage('');
        startTransition(async () => {
            const result = await revokeAccessInvitation(id);
            if (!result.success) {
                setMessage(result.message || 'Не удалось отозвать ссылку.');
                return;
            }
            setInvitations((current) => current.map((item) => item.id === id ? { ...item, revoked: true } : item));
            setMessage(result.message || 'Ссылка-приглашение отозвана.');
        });
    };

    const handleCopyInviteLink = async (token: string) => {
        const link = buildInviteLink(token);
        try {
            await navigator.clipboard.writeText(link);
            setCopiedToken(token);
            setTimeout(() => setCopiedToken(''), 2000);
        } catch {
            setMessage(link);
        }
    };

    return (
        <div className="w-full space-y-5 px-4 py-6 md:px-6 md:py-8">
            <div>
                <p className="text-sm md:text-base text-gray-500">Управление аккаунтами, ролями, бизнес-допусками и маршрутной матрицей доступа.</p>
            </div>

            {/* Две подстраницы: кто у нас работает и что кому можно. */}
            <div className="flex items-center gap-1 border-b border-gray-200">
                {([['users', 'Пользователи'], ['rights', 'Права']] as const).map(([code, label]) => (
                    <button
                        key={code}
                        type="button"
                        onClick={() => setTab(code)}
                        className={`border-b-2 px-4 py-2 text-sm font-black ${
                            tab === code
                                ? 'border-blue-600 text-blue-700'
                                : 'border-transparent text-gray-500 hover:text-gray-800'
                        }`}
                    >
                        {label}
                    </button>
                ))}
            </div>

            {message && <div className="rounded-2xl border border-blue-100 bg-blue-50 px-4 py-2.5 text-sm text-blue-700">{message}</div>}

            {showSqlGuide && (
                <div className="rounded-3xl border-2 border-amber-200 bg-amber-50 p-5">
                    <h2 className="text-lg font-black text-amber-900 mb-2">Нужны таблицы для сохранения прав</h2>
                    <p className="text-sm text-amber-800 mb-3">Примени миграции для таблиц access_route_rules и access_role_capabilities, после этого будут сохраняться и доступы к разделам, и бизнес-права ролей.</p>
                    <pre className="overflow-x-auto rounded-2xl border border-amber-200 bg-white p-3 text-[10px] text-gray-800">{`CREATE TABLE IF NOT EXISTS public.access_route_rules (
    prefix TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    description TEXT,
    category TEXT,
    allowed_roles public.app_role[] NOT NULL DEFAULT ARRAY['admin']::public.app_role[],
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.access_role_capabilities (
    role public.app_role PRIMARY KEY,
    data_scope TEXT NOT NULL DEFAULT 'own',
    edit_scope TEXT NOT NULL DEFAULT 'own',
    can_view_analytics BOOLEAN NOT NULL DEFAULT false,
    can_view_audit BOOLEAN NOT NULL DEFAULT false,
    can_view_salary BOOLEAN NOT NULL DEFAULT false,
    can_view_settings BOOLEAN NOT NULL DEFAULT false,
    can_manage_users BOOLEAN NOT NULL DEFAULT false,
    can_run_bulk_operations BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.access_invitations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    token TEXT NOT NULL UNIQUE,
    role public.app_role NOT NULL,
    retail_crm_manager_id BIGINT,
    first_name TEXT,
    last_name TEXT,
    note TEXT,
    revoked BOOLEAN NOT NULL DEFAULT false,
    used_count INTEGER NOT NULL DEFAULT 0,
    last_used_at TIMESTAMPTZ,
    created_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);`}</pre>
                </div>
            )}

            {tab === 'rights' && (
            <section className="rounded-3xl border border-gray-100 bg-white p-5 shadow-xl shadow-gray-100 space-y-4">
                <div className="flex items-start justify-between gap-3">
                    <div>
                        <h2 className="text-lg font-black text-gray-900 mb-1">Бизнес-права ролей</h2>
                        <p className="text-sm text-gray-500">Здесь настраивается смысл роли: чьи данные она видит, что редактирует и какие рабочие блоки ей доступны. Это отдельный уровень прав, не равный просто доступу к URL.</p>
                    </div>
                    <button onClick={handleSaveRoleCapabilities} disabled={isPending} className="rounded-2xl bg-gray-900 px-4 py-2.5 text-sm font-black text-white disabled:opacity-50">Сохранить роли</button>
                </div>

                <div className="overflow-x-auto">
                    <div className="min-w-[980px] space-y-2">
                        <div className="grid gap-2 px-1 text-[10px] font-black uppercase tracking-widest text-gray-400" style={{ gridTemplateColumns: `220px repeat(${orderedRoleCapabilities.length}, minmax(0, 1fr))` }}>
                            <div>Параметр</div>
                            {orderedRoleCapabilities.map((item) => <div key={item.role} className="text-center">{ROLE_LABELS[item.role]}</div>)}
                        </div>

                        <div className="grid gap-2 items-center" style={{ gridTemplateColumns: `220px repeat(${orderedRoleCapabilities.length}, minmax(0, 1fr))` }}>
                            <div className="text-sm font-semibold text-gray-700">Чьи данные видит</div>
                            {orderedRoleCapabilities.map((item) => (
                                <select key={item.role} value={item.dataScope} onChange={(event) => handleRoleCapabilityField(item.role, 'dataScope', event.target.value as RoleCapabilityProfile['dataScope'])} className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm">
                                    {Object.entries(DATA_SCOPE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                                </select>
                            ))}
                        </div>

                        <div className="grid gap-2 items-center" style={{ gridTemplateColumns: `220px repeat(${orderedRoleCapabilities.length}, minmax(0, 1fr))` }}>
                            <div className="text-sm font-semibold text-gray-700">Что редактирует</div>
                            {orderedRoleCapabilities.map((item) => (
                                <select key={item.role} value={item.editScope} onChange={(event) => handleRoleCapabilityField(item.role, 'editScope', event.target.value as RoleCapabilityProfile['editScope'])} className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm">
                                    {Object.entries(EDIT_SCOPE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                                </select>
                            ))}
                        </div>

                        {[
                            ['canViewAnalytics', 'Доступ к аналитике'],
                            ['canViewAudit', 'Доступ к аудиту ОКК'],
                            ['canViewSalary', 'Доступ к зарплате'],
                            ['canViewSettings', 'Доступ к настройкам'],
                            ['canManageUsers', 'Управление пользователями и ролями'],
                            ['canRunBulkOperations', 'Массовые операции'],
                        ].map(([field, label]) => (
                            <div key={field} className="grid gap-2 items-center" style={{ gridTemplateColumns: `220px repeat(${orderedRoleCapabilities.length}, minmax(0, 1fr))` }}>
                                <div className="text-sm font-semibold text-gray-700">{label}</div>
                                {orderedRoleCapabilities.map((item) => (
                                    <label key={item.role} className="flex items-center justify-center rounded-xl border border-gray-200 bg-gray-50 px-3 py-2">
                                        <input type="checkbox" checked={Boolean(item[field as keyof RoleCapabilityProfile])} onChange={(event) => handleRoleCapabilityField(item.role, field as keyof RoleCapabilityProfile, event.target.checked as never)} aria-label={`${label} — ${ROLE_LABELS[item.role]}`} />
                                    </label>
                                ))}
                            </div>
                        ))}
                    </div>
                </div>
            </section>
            )}

            {tab === 'users' && (
            <section>
                <div className="rounded-3xl border border-gray-100 bg-white p-5 shadow-xl shadow-gray-100">
                    <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 mb-4">
                        <div>
                            <h2 className="text-lg font-black text-gray-900">Все аккаунты</h2>
                            <p className="text-sm text-gray-500">Редактирование ролей, логинов и привязки к RetailCRM-менеджеру.</p>
                        </div>
                        <div className="flex w-full items-center gap-3 md:w-auto">
                            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Поиск по логину, email, ФИО, роли" className="w-full md:w-72 rounded-2xl border border-gray-200 bg-gray-50 px-4 py-2.5 text-sm outline-none transition-all focus:border-blue-500" />
                            {/* Форма создания живёт в окне: на полотне она занимала треть
                                ширины и мешала таблице (просьба владельца 04.10.2026). */}
                            <button
                                type="button"
                                onClick={() => setCreateOpen(true)}
                                className="shrink-0 rounded-2xl bg-blue-600 px-5 py-2.5 text-sm font-black text-white hover:bg-blue-700"
                            >
                                Создать
                            </button>
                        </div>
                    </div>

                    {/* Таблица людей по эталону golds/GOLD_UI_TABLES.md: шапка
                        закреплена, строки чередуются и подсвечиваются, пустое
                        значение — прочерк. Карточка открывается по клику на строку. */}
                    <div className="max-h-[calc(100vh-240px)] overflow-auto border border-gray-200">
                        <table className="w-full text-sm">
                            <thead className="sticky top-0 z-10 bg-gray-50">
                                <tr className="text-left text-[10px] uppercase tracking-widest text-gray-500">
                                    <th className="px-4 py-3 font-black">Имя</th>
                                    <th className="px-4 py-3 font-black">Логин</th>
                                    <th className="px-4 py-3 font-black">Почта</th>
                                    <th className="px-4 py-3 font-black">Роль</th>
                                    <th className="px-4 py-3 font-black">Менеджер в CRM</th>
                                    <th className="px-4 py-3 font-black">Тип входа</th>
                                </tr>
                            </thead>
                            <tbody>
                                {filteredAccounts.length === 0 && (
                                    <tr>
                                        <td colSpan={6} className="px-4 py-6 text-center text-gray-500">Никого не нашли.</td>
                                    </tr>
                                )}
                                {filteredAccounts.map((account, index) => {
                                    const key = `${account.source}:${account.id}`;
                                    const managerLabel = initialManagers.find((m) => m.id === account.retail_crm_manager_id)?.label;
                                    const fullName = [account.last_name, account.first_name].filter(Boolean).join(' ');
                                    return (
                                        <tr
                                            key={key}
                                            onClick={() => setOpenAccount(openAccount === key ? null : key)}
                                            className={`cursor-pointer border-t border-gray-100 hover:bg-blue-50 ${
                                                openAccount === key ? 'bg-blue-50' : index % 2 ? 'bg-gray-50/60' : 'bg-white'
                                            }`}
                                        >
                                            {/* Сначала человек, потом логин: «service_test»
                                                первой колонкой — это код в интерфейсе
                                                (закон «только человеческий язык»). */}
                                            <td className="px-4 py-3 font-semibold text-gray-900">
                                                {fullName || account.email || account.username || 'Без имени'}
                                            </td>
                                            <td className="px-4 py-3 text-gray-500">
                                                {account.username || <span className="text-gray-300">—</span>}
                                            </td>
                                            <td className="px-4 py-3 text-gray-700">{account.email || <span className="text-gray-300">—</span>}</td>
                                            <td className="px-4 py-3 text-gray-700">{ROLE_LABELS[account.role]}</td>
                                            <td className="px-4 py-3 text-gray-700">{managerLabel || <span className="text-gray-300">—</span>}</td>
                                            <td className="px-4 py-3 text-gray-500">{ACCOUNT_SOURCE_LABELS[account.source]}</td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>

                    {/* Карточка выбранного человека: та же правка, что была в списке. */}
                    <div className="mt-4 space-y-3">
                        {filteredAccounts.filter((account) => `${account.source}:${account.id}` === openAccount).map((account) => (
                            <div key={`${account.source}:${account.id}`} className="rounded-2xl border border-gray-200 bg-gray-50/70 p-3.5">
                                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex items-center gap-2">
                                        <h3 className="text-sm font-black text-gray-900" data-ui-audit-code="ok">{account.username || account.email || 'Без имени'}</h3>
                                        <span className="rounded-full bg-white px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-gray-500 ring-1 ring-gray-200">{ACCOUNT_SOURCE_LABELS[account.source]}</span>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <button onClick={() => handleCreateInvitationForAccount(account)} disabled={isPending} className="rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm font-black text-gray-700 disabled:opacity-50">Ссылка-приглашение</button>
                                        <button onClick={() => handleSaveAccount(account)} disabled={isPending} className="rounded-xl bg-blue-600 px-4 py-2 text-sm font-black text-white disabled:opacity-50">Сохранить</button>
                                        {(account.username || '').toLowerCase() !== 'admin' && (
                                            <button onClick={() => handleDeleteAccount(account)} disabled={isPending} className="rounded-xl border border-red-200 bg-white px-3 py-2 text-sm font-black text-red-600 disabled:opacity-50">Удалить</button>
                                        )}
                                    </div>
                                </div>

                                <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
                                    <div className="md:col-span-3">
                                        <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">Логин</label>
                                        <input data-ui-audit-code="ok" value={account.username || ''} onChange={(event) => handleAccountField(account.id, account.source, 'username', event.target.value)} className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm" />
                                    </div>
                                    <div className="md:col-span-3">
                                        <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">Email</label>
                                        <input value={account.email || ''} onChange={(event) => handleAccountField(account.id, account.source, 'email', event.target.value)} className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm" />
                                    </div>
                                    <div className="md:col-span-2">
                                        <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">Роль</label>
                                        <select value={account.role} onChange={(event) => handleAccountField(account.id, account.source, 'role', event.target.value as AppRole)} className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm">
                                            {APP_ROLES.map((role) => <option key={role} value={role}>{ROLE_LABELS[role]}</option>)}
                                        </select>
                                    </div>
                                    <div className="md:col-span-2">
                                        <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">Имя</label>
                                        <input value={account.first_name || ''} onChange={(event) => handleAccountField(account.id, account.source, 'first_name', event.target.value)} className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm" />
                                    </div>
                                    <div className="md:col-span-2">
                                        <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">Фамилия</label>
                                        <input value={account.last_name || ''} onChange={(event) => handleAccountField(account.id, account.source, 'last_name', event.target.value)} className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm" />
                                    </div>
                                    <div className="md:col-span-4">
                                        <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">Новый пароль</label>
                                        <input type="password" value={account.password || ''} onChange={(event) => handleAccountField(account.id, account.source, 'password', event.target.value)} placeholder="Оставьте пустым, чтобы не менять" className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm" />
                                    </div>
                                    <div className="md:col-span-8">
                                        <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">Привязка к менеджеру RetailCRM</label>
                                        <select value={account.retail_crm_manager_id || ''} onChange={(event) => handleAccountField(account.id, account.source, 'retail_crm_manager_id', event.target.value ? Number(event.target.value) : null)} className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm" disabled={!isSalesManagerRole(account.role)}>
                                            <option value="">Без привязки</option>
                                            {initialManagers.map((manager) => <option key={manager.id} value={manager.id}>{manager.label}{manager.active ? '' : ' (не активен)'}</option>)}
                                        </select>
                                    </div>
                                </div>

                                {invitationsForAccount(account).length > 0 && (
                                    <div className="mt-3 space-y-2 border-t border-gray-200 pt-3">
                                        <div className="text-[10px] font-black uppercase tracking-widest text-gray-400">Ссылки-приглашения с правами «{ROLE_LABELS[account.role]}»</div>
                                        {invitationsForAccount(account).map((invitation) => (
                                            <div key={invitation.id} className="flex items-center gap-2">
                                                <input readOnly value={buildInviteLink(invitation.token)} className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-xs text-gray-600" onFocus={(event) => event.target.select()} />
                                                <button onClick={() => handleCopyInviteLink(invitation.token)} className="shrink-0 rounded-xl bg-blue-600 px-3 py-2 text-xs font-black text-white">{copiedToken === invitation.token ? 'Скопировано' : 'Копировать'}</button>
                                                <button onClick={() => handleRevokeInvitation(invitation.id)} disabled={isPending} className="shrink-0 rounded-xl border border-red-200 bg-white px-3 py-2 text-xs font-black text-red-600 disabled:opacity-50">Отозвать</button>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ))}
                    </div>
                </div>

                {createOpen && (
                <div
                    className="fixed inset-0 z-[998] flex items-start justify-center overflow-auto bg-black/40 p-6"
                    onClick={() => setCreateOpen(false)}
                >
                    <div className="w-full max-w-lg rounded-3xl border border-gray-100 bg-white p-5" onClick={(event) => event.stopPropagation()}>
                        <div className="mb-1 flex items-start justify-between gap-3">
                            <h2 className="text-lg font-black text-gray-900">Новый аккаунт</h2>
                            <button type="button" onClick={() => setCreateOpen(false)} className="px-2 text-xl leading-none text-gray-400 hover:text-gray-900" title="Закрыть">×</button>
                        </div>
                        <p className="text-sm text-gray-500 mb-4">Можно создать основной аккаунт по email или локальный аккаунт по логину.</p>

                        <div className="grid grid-cols-1 gap-2.5">
                            <div>
                                <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">Тип</label>
                                <select value={newAccount.accountType} onChange={(event) => setNewAccount((current) => ({ ...current, accountType: event.target.value as 'profile' | 'legacy' }))} className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm">
                                    <option value="legacy">Локальный аккаунт</option>
                                    <option value="profile">Основной аккаунт</option>
                                </select>
                            </div>
                            {newAccount.accountType === 'profile' && (
                                <div>
                                    <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">Email</label>
                                    <input value={newAccount.email} onChange={(event) => setNewAccount((current) => ({ ...current, email: event.target.value }))} className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm" />
                                </div>
                            )}
                            <div>
                                <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">Логин</label>
                                <input value={newAccount.username} onChange={(event) => setNewAccount((current) => ({ ...current, username: event.target.value }))} className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm" />
                            </div>
                            <div>
                                <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">Пароль</label>
                                <input type="password" value={newAccount.password} onChange={(event) => setNewAccount((current) => ({ ...current, password: event.target.value }))} className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm" />
                            </div>
                            <div className="grid grid-cols-2 gap-3">
                                <input value={newAccount.first_name} onChange={(event) => setNewAccount((current) => ({ ...current, first_name: event.target.value }))} placeholder="Имя" className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm" />
                                <input value={newAccount.last_name} onChange={(event) => setNewAccount((current) => ({ ...current, last_name: event.target.value }))} placeholder="Фамилия" className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm" />
                            </div>
                            <div className="grid grid-cols-2 gap-3">
                                <select value={newAccount.role} onChange={(event) => setNewAccount((current) => ({ ...current, role: event.target.value as AppRole }))} className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm">
                                    {APP_ROLES.map((role) => <option key={role} value={role}>{ROLE_LABELS[role]}</option>)}
                                </select>
                                <select value={newAccount.retail_crm_manager_id} onChange={(event) => setNewAccount((current) => ({ ...current, retail_crm_manager_id: event.target.value }))} className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm" disabled={!isSalesManagerRole(newAccount.role)}>
                                    <option value="">Без привязки</option>
                                    {initialManagers.map((manager) => <option key={manager.id} value={manager.id}>{manager.label}</option>)}
                                </select>
                            </div>
                            <button onClick={handleCreateAccount} disabled={isPending} className="rounded-2xl bg-blue-600 px-4 py-2.5 text-sm font-black text-white disabled:opacity-50">Создать аккаунт</button>
                        </div>
                    </div>
                </div>
                )}
            </section>
            )}

            {tab === 'rights' && (
            <section className="rounded-3xl border border-gray-100 bg-white p-5 shadow-xl shadow-gray-100">
                <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-3 mb-4">
                    <div className="max-w-3xl">
                        <h2 className="text-lg font-black text-gray-900">Доступ к разделам</h2>
                        <p className="text-sm text-gray-500">Здесь настраивается только вход в разделы и API. Права на просмотр чужих данных и уровень редактирования регулируются бизнес-логикой системы.</p>
                    </div>
                    <button onClick={handleSaveRouteRules} disabled={isPending} className="w-full lg:w-auto rounded-2xl bg-blue-600 px-4 py-2.5 text-sm font-black text-white disabled:opacity-50">Сохранить права</button>
                </div>

                <div className="max-h-[calc(100vh-300px)] overflow-auto rounded-2xl border border-gray-100">
                    <table className="min-w-[860px] w-full border-separate border-spacing-0">
                        <thead className="sticky top-0 z-10 bg-white">
                            <tr>
                                <th className="border-b border-gray-200 px-4 py-3 text-left text-[10px] font-black uppercase tracking-widest text-gray-400">Раздел</th>
                                {ROLE_DISPLAY_ORDER.map((role) => (
                                    <th key={role} className="border-b border-gray-200 px-3 py-3 text-center text-[10px] font-black uppercase tracking-widest text-gray-400">
                                        {ROLE_LABELS[role]}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        {Object.entries(groupedRules).map(([category, rules]) => (
                            <tbody key={category}>
                                <tr>
                                    <td colSpan={ROLE_DISPLAY_ORDER.length + 1} className="bg-gray-50 px-4 py-2 text-[10px] font-black uppercase tracking-[0.18em] text-gray-500 border-b border-t border-gray-200 first:border-t-0">
                                        {category}
                                    </td>
                                </tr>
                                {rules.map((rule) => (
                                    <tr key={rule.prefix} className="bg-white align-top">
                                        <td className="border-b border-gray-100 px-4 py-3.5">
                                            <div className="min-w-0 pr-3">
                                                <div className="text-sm font-black text-gray-900 leading-tight">{rule.label}</div>
                                                <div className="mt-0.5 text-xs text-gray-400 break-all">{rule.prefix}</div>
                                                {rule.description && <div className="mt-1 text-xs leading-snug text-gray-500">{rule.description}</div>}
                                            </div>
                                        </td>
                                        {ROLE_DISPLAY_ORDER.map((role) => (
                                            <td key={role} className="border-b border-gray-100 px-3 py-3 text-center align-middle">
                                                <label className="inline-flex h-11 w-11 items-center justify-center rounded-xl border border-gray-200 bg-gray-50">
                                                    <input type="checkbox" checked={rule.allowed.includes(role)} onChange={() => handleRouteRoleToggle(rule.prefix, role)} aria-label={`${ROLE_LABELS[role]} — ${rule.label}`} />
                                                </label>
                                            </td>
                                        ))}
                                    </tr>
                                ))}
                            </tbody>
                        ))}
                    </table>
                </div>
            </section>
            )}
        </div>
    );
}