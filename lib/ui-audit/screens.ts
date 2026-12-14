/**
 * Реестр экранов для режима тестировщика и прогона проверок вёрстки.
 *
 * Один экран = маршрут + (необязательно) шаги, которые открывают вложенное
 * состояние (модалку, панель). Список нужен и скрипту `scripts/ui-audit.ts`
 * (Playwright), и странице `/settings/qa` (режим тестировщика в приложении).
 *
 * Держим в синхроне с `app/**\/page.tsx`: тест `tests/ui-audit-screens.test.ts`
 * падает, если появился маршрут без записи здесь.
 */

export type UiAuditStep =
    /** Клик по первому элементу, подходящему под селектор. */
    | { click: string; label: string }
    /** Подождать появления селектора (мс — таймаут). */
    | { waitFor: string; timeout?: number };

export type UiAuditScreen = {
    /** Уникальный ключ (для имён файлов отчёта). */
    key: string;
    /** Человеческое название. */
    title: string;
    /** Раздел (как в сайдбаре). */
    section: string;
    /** Маршрут. Для динамических — с подставленным примером. */
    path: string;
    /** Маршрут-шаблон из app/ (для сверки с файлами). */
    route: string;
    /** Роль, под которой открываем (по умолчанию admin). */
    role?: 'admin' | 'okk' | 'rop' | 'manager';
    /** Шаги после загрузки — открыть модалку/панель. */
    steps?: UiAuditStep[];
    /** Публичный маршрут (без сессии). */
    public?: boolean;
    /** Экран не проверяем (причина — обязательна). */
    skip?: string;
};

export const UI_AUDIT_VIEWPORTS = [
    { key: 'desktop', title: 'Десктоп 1440×900', width: 1440, height: 900 },
    { key: 'laptop', title: 'Ноутбук 1280×720', width: 1280, height: 720 },
    { key: 'narrow', title: 'Узкое окно 1024×700', width: 1024, height: 700 },
    { key: 'mobile', title: 'Телефон 375×812', width: 375, height: 812 },
] as const;

export type UiAuditViewportKey = (typeof UI_AUDIT_VIEWPORTS)[number]['key'];

export const UI_AUDIT_SCREENS: UiAuditScreen[] = [
    // ── Управление ────────────────────────────────────────────────────────
    { key: 'home', title: 'Центр управления', section: 'Управление', path: '/', route: '/' },
    { key: 'shtab', title: 'Штаб', section: 'Управление', path: '/shtab', route: '/shtab' },
    { key: 'orders', title: 'Заказы', section: 'Управление', path: '/orders', route: '/orders' },
    {
        key: 'orders-card',
        title: 'Заказы → карточка заказа',
        section: 'Управление',
        path: '/orders',
        route: '/orders',
        steps: [
            { waitFor: '[data-ui-audit="order-row"]', timeout: 30000 },
            { click: '[data-ui-audit="order-row"]', label: 'первая строка заказа' },
            { waitFor: '[data-ui-audit="order-modal"]', timeout: 30000 },
        ],
    },
    { key: 'statuses-board', title: 'Статусы и переходы', section: 'Управление', path: '/settings/statuses/board', route: '/settings/statuses/board' },
    { key: 'legal-knowledge', title: 'Правила юротдела', section: 'Юридический отдел', path: '/legal/knowledge', route: '/legal/knowledge' },
    { key: 'public-docs', title: 'Документы компании (для клиента)', section: 'Публичное', path: '/docs/zmk', route: '/docs/[slug]' },
    { key: 'read-gate', title: 'Обязательное прочтение', section: 'Управление', path: '/read-gate', route: '/read-gate' },
    { key: 'read-gate-report', title: 'Чтение разборов', section: 'Управление', path: '/sales-rop/read-gate', route: '/sales-rop/read-gate' },
    { key: 'partial-next-report', title: 'Неполная отработка', section: 'Управление', path: '/sales-rop/partial-next', route: '/sales-rop/partial-next' },
    { key: 'okk', title: 'Контроль качества', section: 'Управление', path: '/okk', route: '/okk' },
    { key: 'okk-audit', title: 'Контроль качества → аудит', section: 'Управление', path: '/okk/audit', route: '/okk/audit' },
    { key: 'okk-criteria', title: 'Контроль качества → критерии', section: 'Управление', path: '/okk/criteria', route: '/okk/criteria' },
    { key: 'agents', title: 'Все ИИ-агенты', section: 'Управление', path: '/agents', route: '/agents' },
    { key: 'agents-katerina', title: 'Агент Катерина (почта)', section: 'Управление', path: '/agents/katerina', route: '/agents/katerina' },
    { key: 'agents-relevance', title: 'Агент актуальности', section: 'Управление', path: '/agents/relevance', route: '/agents/relevance' },
    { key: 'ai-tools', title: 'Согласование отмен', section: 'Управление', path: '/settings/ai-tools', route: '/settings/ai-tools' },
    { key: 'violations', title: 'Нарушения', section: 'Управление', path: '/violations', route: '/violations' },
    { key: 'payments', title: 'Платежи', section: 'Управление', path: '/payments', route: '/payments' },
    { key: 'efficiency', title: 'Эффективность', section: 'Управление', path: '/efficiency', route: '/efficiency' },

    // ── Аналитика ─────────────────────────────────────────────────────────
    { key: 'analytics', title: 'Хаб аналитики', section: 'Аналитика', path: '/analytics', route: '/analytics' },
    { key: 'analytics-now', title: 'Что делать сейчас', section: 'Аналитика', path: '/analytics/now', route: '/analytics/now' },
    { key: 'analytics-quality', title: 'Аналитика → качество', section: 'Аналитика', path: '/analytics/quality', route: '/analytics/quality' },
    { key: 'analytics-violations', title: 'Аналитика → нарушения', section: 'Аналитика', path: '/analytics/violations', route: '/analytics/violations' },
    { key: 'analytics-manager', title: 'Аналитика → менеджер', section: 'Аналитика', path: '/analytics/managers/1', route: '/analytics/managers/[id]' },

    // ── Зарплата ──────────────────────────────────────────────────────────
    { key: 'salary', title: 'Зарплата ОП', section: 'Зарплата', path: '/salary', route: '/salary' },
    { key: 'salary-my', title: 'Моя зарплата', section: 'Зарплата', path: '/salary/my', route: '/salary/my' },
    { key: 'salary-settings', title: 'Настройки мотивации', section: 'Зарплата', path: '/salary/settings', route: '/salary/settings' },

    // ── Связь ─────────────────────────────────────────────────────────────
    { key: 'lead-catcher', title: 'Ловец лидов', section: 'Связь', path: '/okk/lead-catcher', route: '/okk/lead-catcher' },
    { key: 'lead-catcher-analytics', title: 'Ловец лидов → аналитика', section: 'Связь', path: '/lead-catcher/admin/analytics', route: '/lead-catcher/admin/analytics' },

    // ── Юридический отдел ─────────────────────────────────────────────────
    { key: 'order-new', title: 'Новый заказ', section: 'ОКК', path: '/orders/new', route: '/orders/new' },
    { key: 'clients', title: 'Клиенты', section: 'ОКК', path: '/clients', route: '/clients' },
    { key: 'client-card', title: 'Карточка клиента', section: 'ОКК', path: '/clients/1', route: '/clients/[id]' },
    { key: 'clients-development', title: 'Клиенты развития', section: 'ОКК', path: '/clients/development', route: '/clients/development' },

    { key: 'legal', title: 'Реестр исполнительных производств', section: 'Юридический отдел', path: '/legal', route: '/legal' },
    { key: 'legal-helpdesk', title: 'Юридический помощник', section: 'Юридический отдел', path: '/legal/helpdesk', route: '/legal/helpdesk' },
    { key: 'legal-enforcement-case', title: 'Карточка исполнительного производства', section: 'Юридический отдел', path: '/legal/enforcement/1', route: '/legal/enforcement/[id]' },
    { key: 'emails', title: 'Письма', section: 'CRM', path: '/emails', route: '/emails' },
    { key: 'files', title: 'Файлы', section: 'CRM', path: '/files', route: '/files' },
    { key: 'improvements', title: 'Доработки', section: 'CRM', path: '/improvements', route: '/improvements' },
    {
        key: 'emails-triage',
        title: 'Письма → Разбор',
        section: 'CRM',
        path: '/emails',
        route: '/emails',
        steps: [
            { click: '[data-ui-audit="emails-scope-unlinked"]', label: 'вкладка «Разбор»' },
            { waitFor: 'table', timeout: 20000 },
        ],
    },
    {
        key: 'emails-mine',
        title: 'Письма → Мои',
        section: 'CRM',
        path: '/emails',
        route: '/emails',
        steps: [
            { click: '[data-ui-audit="emails-scope-mine"]', label: 'вкладка «Мои»' },
            { waitFor: 'table', timeout: 20000 },
        ],
    },
    { key: 'notifications', title: 'Оповещения', section: 'CRM', path: '/notifications', route: '/notifications' },
    { key: 'help', title: 'Инструкции', section: 'CRM', path: '/help', route: '/help' },
    { key: 'help-article', title: 'Инструкция', section: 'CRM', path: '/help/bulk-email', route: '/help/[slug]' },
    { key: 'calls', title: 'Звонки', section: 'CRM', path: '/calls', route: '/calls' },
    { key: 'legal-approvals', title: 'Документы на согласовании', section: 'Юридический отдел', path: '/legal/approvals', route: '/legal/approvals' },
    { key: 'legal-claims', title: 'Претензии', section: 'Юридический отдел', path: '/legal/claims', route: '/legal/claims' },
    { key: 'legal-matters', title: 'Суды', section: 'Юридический отдел', path: '/legal/matters', route: '/legal/matters' },
    { key: 'legal-matter-card', title: 'Карточка дела', section: 'Юридический отдел', path: '/legal/matters/1', route: '/legal/matters/[id]' },

    // ── Система ───────────────────────────────────────────────────────────
    { key: 'settings', title: 'Настройки', section: 'Система', path: '/settings', route: '/settings' },
    { key: 'settings-status', title: 'Статус систем', section: 'Система', path: '/settings/status', route: '/settings/status' },
    { key: 'settings-access', title: 'Доступы и права', section: 'Система', path: '/settings/access', route: '/settings/access' },
    { key: 'settings-legal-entities', title: 'Наши юрлица', section: 'Система', path: '/settings/legal-entities', route: '/settings/legal-entities' },
    { key: 'settings-managers', title: 'Менеджеры', section: 'Система', path: '/settings/managers', route: '/settings/managers' },
    { key: 'settings-notifications', title: 'Уведомления', section: 'Система', path: '/settings/notifications', route: '/settings/notifications' },
    { key: 'settings-sales-rop', title: 'Бот-РОП', section: 'Система', path: '/settings/sales-rop', route: '/settings/sales-rop' },
    { key: 'settings-rules', title: 'Правила', section: 'Система', path: '/settings/rules', route: '/settings/rules' },
    { key: 'settings-templates', title: 'Шаблоны документов', section: 'Система', path: '/settings/templates', route: '/settings/templates' },
    { key: 'settings-widget', title: 'Виджет на сайт', section: 'Система', path: '/settings/widget', route: '/settings/widget' },
    { key: 'settings-profile', title: 'Личный профиль', section: 'Система', path: '/settings/profile', route: '/settings/profile' },
    { key: 'settings-qa', title: 'Режим тестировщика', section: 'Система', path: '/settings/qa', route: '/settings/qa' },
    { key: 'settings-ui-events', title: 'Где спотыкаются', section: 'Система', path: '/settings/ui-events', route: '/settings/ui-events' },

    // ── AI Центр ──────────────────────────────────────────────────────────
    { key: 'settings-ai', title: 'Настройка промпта', section: 'AI Центр', path: '/settings/ai', route: '/settings/ai' },
    { key: 'settings-ai-examples', title: 'Примеры обучения', section: 'AI Центр', path: '/settings/ai/training-examples', route: '/settings/ai/training-examples' },
    { key: 'settings-prompts', title: 'Промпты', section: 'AI Центр', path: '/settings/prompts', route: '/settings/prompts' },
    { key: 'settings-ai-costs', title: 'Расходы на ИИ', section: 'AI Центр', path: '/settings/ai-costs', route: '/settings/ai-costs' },

    // ── Публичные ─────────────────────────────────────────────────────────
    { key: 'login', title: 'Вход', section: 'Публичные', path: '/login', route: '/login', public: true },
    { key: 'forgot-password', title: 'Восстановление пароля', section: 'Публичные', path: '/forgot-password', route: '/forgot-password', public: true },
    { key: 'reset-password', title: 'Новый пароль', section: 'Публичные', path: '/reset-password', route: '/reset-password', public: true },
    { key: 'invite', title: 'Приглашение', section: 'Публичные', path: '/invite/test', route: '/invite/[token]', public: true },
    { key: 'lead-proposal', title: 'КП для клиента (ловец лидов)', section: 'Публичные', path: '/lead-catcher/proposal/test', route: '/lead-catcher/proposal/[token]', public: true },
    { key: 'lead-invoice', title: 'Счёт для клиента (ловец лидов)', section: 'Публичные', path: '/lead-catcher/invoice/test', route: '/lead-catcher/invoice/[token]', public: true },

    // ── Служебные (не проверяем) ──────────────────────────────────────────
    { key: 'settings-statuses', title: 'Статусы заказов (старый адрес)', section: 'Служебные', path: '/settings/statuses', route: '/settings/statuses', skip: 'только переадресует в «Статусы и переходы»' },
    { key: 'debug-action', title: 'Отладка действий', section: 'Служебные', path: '/debug-action', route: '/debug-action', skip: 'отладочная страница разработчика' },
    { key: 'debug-db', title: 'Отладка БД', section: 'Служебные', path: '/debug-db', route: '/debug-db', skip: 'отладочная страница разработчика' },
];

export function getUiAuditScreen(key: string): UiAuditScreen | undefined {
    return UI_AUDIT_SCREENS.find((s) => s.key === key);
}
