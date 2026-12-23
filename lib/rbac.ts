import type { AppSession, AppRole } from '@/lib/auth';

export const APP_ROLES: AppRole[] = ['admin', 'okk', 'rop', 'manager', 'client_dev', 'jurist', 'logistics', 'logistics_view', 'buhgalter', 'demo'];

export type RouteRule = {
    prefix: string;
    label: string;
    description: string;
    category: string;
    allowed: AppRole[];
};

/**
 * Сервисные маршруты: обслуживают саму механику экранов — состав выпадающих
 * списков фильтра, сохранённые наборы фильтров, список менеджеров для фильтра.
 * Данных заказа или денег они не отдают, поэтому правом в реестре доступов не
 * являются: иначе каждая новая роль открывает страницу заказов с мёртвой
 * панелью фильтров и человек видит пустой экран вместо работы (решение
 * владельца 13.10.2026).
 *
 * Доступны любой вошедшей роли — саму сессию по-прежнему проверяет middleware.
 */
export const SERVICE_ROUTES = [
    '/api/okk/filter-options',
    '/api/okk/filter-presets',
    '/api/okk/managers',
];

export function isServiceRoute(pathname: string): boolean {
    return SERVICE_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`));
}

const BASE_ROUTE_RULES: RouteRule[] = [
    { prefix: '/api/agents/katerina', label: 'API настроек Катерины', description: 'Адреса отделов и режимы пересылки/заказов агента-секретаря.', category: 'Управление', allowed: ['admin', 'rop'] },
    { prefix: '/shtab', label: 'Штаб владельца', description: 'Рабочее место собственника по методологии «Альянс Стратег»: реестр минусов, разборы, карта ресурсов, стратегии.', category: 'Управление', allowed: ['admin'] },
    { prefix: '/api/shtab', label: 'API Штаба владельца', description: 'Серверные методы Штаба: состояние, минусы, разборы, цели.', category: 'Управление', allowed: ['admin'] },
    // Служебные машинные эндпоинты: авторизуются собственным токеном (SHTAB_DUTY_TOKEN,
    // secret_token вебхука Telegram), а не сессией. Правило нужно, чтобы человек из
    // браузера не попадал туда по корневому фолбэку.
    { prefix: '/api/duty', label: 'API дежурного консультанта ЦехУспеха', description: 'Задачи, отчёт и знания дежурного; доступ по служебному токену.', category: 'Управление', allowed: ['admin'] },
    { prefix: '/api/telegram', label: 'API Telegram-ботов', description: 'Вебхуки Telegram (ассистент РОПа); проверка — секрет вебхука.', category: 'Управление', allowed: ['admin'] },
    { prefix: '/api/calls', label: 'API телефона', description: 'Звонки менеджера из интерфейса: начать звонок, история, поток событий.', category: 'Управление', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/assistant', label: 'API помощника менеджера', description: 'Действия, которые помощник подготовил: письмо клиенту и звонок — выполняются только после подтверждения человеком.', category: 'Управление', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/orders', label: 'API заказов', description: 'Данные заказа, документы (КП и счёт), письма и задачи по заказу.', category: 'ОКК', allowed: ['admin', 'buhgalter', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/settings/legal-entities', label: 'Наши юрлица', description: 'Карточки наших юрлиц: ставка НДС, подписанты, связь с магазином RetailCRM.', category: 'Система', allowed: ['admin', 'rop'] },
    { prefix: '/api/settings/legal-entities', label: 'API наших юрлиц', description: 'Чтение и правка карточек юрлиц.', category: 'Система', allowed: ['admin', 'rop'] },
    { prefix: '/orders/new', label: 'Новый заказ', description: 'Создание заказа менеджером: клиент, состав из каталога сайта, комментарий.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/orders/create', label: 'API создания заказа', description: 'Заводит заказ в RetailCRM из нашего интерфейса.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/help', label: 'Справка по работе системы', description: 'Инструкции для сотрудников: как пользоваться системой. Открыта всем ролям.', category: 'ОКК', allowed: ['admin', 'buhgalter', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist', 'demo'] },
    { prefix: '/notifications', label: 'Оповещения', description: 'Лента писем, задач и звонков по заказам человека.', category: 'ОКК', allowed: ['admin', 'buhgalter', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/notifications', label: 'API центра оповещений', description: 'Лента писем, задач и звонков по заказам человека с отметкой «прочитано».', category: 'ОКК', allowed: ['admin', 'buhgalter', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/calls/alerts', label: 'API оповещений о звонках', description: 'Входящие звонки для всплывающего оповещения: кто звонит и по какому заказу.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/orders/bulk-email', label: 'API письма по нескольким заказам', description: 'Массовая отправка писем по выбранным заказам и перенос даты контакта.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics'] },
    { prefix: '/api/orders/duplicates', label: 'API похожих заказов', description: 'Кандидаты в дубли для заказа: та же карточка, ИНН, почта, телефон или состав за 30 дней.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/orders/duplicates/search', label: 'API свободного поиска дубля', description: 'Поиск похожих заказов своими словами из карточки заказа: товар, город, заказчик, ИНН, телефон.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/orders/task-alerts', label: 'API оповещений о задачах', description: 'Новые задачи по заказам — для всплывающего оповещения.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/address/parse', label: 'API разбора адреса', description: 'Разбор скопированного адреса доставки на область, город и индекс (Dadata).', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/catalog', label: 'API каталога сайта', description: 'Поиск товара на сайте для состава заказа.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/clients', label: 'Клиенты', description: 'Реестр клиентов и карточка клиента: реквизиты, связанные карточки одного юрлица, заказы.', category: 'ОКК', allowed: ['admin', 'buhgalter', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/clients/create', label: 'API создания клиента', description: 'Заведение нового клиента вручную.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager'] },
    { prefix: '/api/clients/requisites-lookup', label: 'API реквизитов по ИНН', description: 'Государственные данные компании по ИНН для карточки клиента.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics'] },
    { prefix: '/api/clients/requisites-from-file', label: 'API реквизитов из файла', description: 'Разбор присланной карточки предприятия.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics'] },
    { prefix: '/api/payments/upload-statement', label: 'API загрузки выписки', description: 'Загрузка банковской выписки файлом, когда обмена с банком нет.', category: 'Платежи', allowed: ['admin', 'rop', 'okk'] },
    { prefix: '/api/calls/orders-by-phone', label: 'API заказов по номеру телефона', description: 'Заказы, которым принадлежит номер, — чтобы указать заказ до набора. Только чтение.', category: 'Звонки', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics'] },
    { prefix: '/api/calls/active', label: 'API звонков, идущих сейчас', description: 'Всплывающее окно о звонке: кто звонит и по какому заказу.', category: 'Звонки', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics'] },
    { prefix: '/api/proxy/audio', label: 'API записи разговора', description: 'Отдаёт запись разговора из хранилища Телфина, чтобы её можно было послушать прямо в списке звонков.', category: 'Звонки', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/company-groups', label: 'API групп компаний', description: 'Поиск групп компаний для объединения карточек одного покупателя.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager'] },
    { prefix: '/improvements', label: 'Доработки', description: 'Реестр доработок системы: сотрудники пишут, что доделать, владелец отмечает выполненные.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist', 'buhgalter'] },
    { prefix: '/api/improvements', label: 'API доработок', description: 'Чтение реестра доработок, запись новой и отметка «выполнено» (её ставит только владелец).', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist', 'buhgalter'] },
    { prefix: '/files', label: 'Файлы', description: 'Все файлы заказов одним списком с поиском по названию файла и номеру заказа.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/files', label: 'API файлов', description: 'Список всех файлов заказов для раздела «Файлы».', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/product-docs', label: 'API паспортов на продукцию', description: 'Поиск паспортов и инструкций в базе ЦехУспеха и выдача самого файла. Только чтение чужой базы.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/files/search', label: 'API поиска файлов', description: 'Поиск файла по названию во всех заказах — чтобы найти паспорт изделия, не помня номер заказа.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/clients/development', label: 'Клиенты развития', description: 'Отбор замолчавших клиентов по давности, сумме и категориям покупок и перезакрепление их на менеджера по развитию клиентов с предпросмотром.', category: 'Продажи', allowed: ['admin', 'rop'] },
    { prefix: '/api/clients/development', label: 'API клиентов развития', description: 'Отбор клиентов развития, предпросмотр и перезакрепление, передача разбуженного клиента в работу.', category: 'Продажи', allowed: ['admin', 'rop'] },
    { prefix: '/api/clients', label: 'API клиентов', description: 'Данные реестра и карточки клиента.', category: 'ОКК', allowed: ['admin', 'buhgalter', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    /**
     * Уставные документы компании для клиента. Маршрут публичный — его
     * пропускает middleware, сессии у клиента нет. Правило нужно, чтобы
     * маршрут не падал в корневое «admin/okk/rop»: иначе наш же интерфейс,
     * открывший ссылку под менеджером, получит 403 (грабля расхождения
     * страница/API).
     */
    { prefix: '/api/public/docs', label: 'API уставных документов', description: 'Отдаёт клиенту документы нашей компании по публичной ссылке /docs/<код>.', category: 'Публичное', allowed: ['admin', 'buhgalter', 'okk', 'rop', 'manager', 'jurist', 'logistics', 'logistics_view', 'demo'] },
    { prefix: '/api/public/mail-open', label: 'Отметка об открытии письма', description: 'Невидимая картинка из письма клиенту: загрузилась — письмо открыли.', category: 'Публичное', allowed: ['admin', 'buhgalter', 'okk', 'rop', 'manager', 'jurist', 'logistics', 'logistics_view', 'demo'] },
    { prefix: '/orders', label: 'Заказы', description: 'Рабочий список заказов с панелью фильтров и статусами, карточка заказа, правка состава и комментариев.', category: 'ОКК', allowed: ['admin', 'buhgalter', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/agents', label: 'Каталог ИИ-агентов', description: 'Справочная страница со всеми агентами, их ролями, связями и prompt contract.', category: 'Управление', allowed: ['admin', 'okk', 'rop'] },
    { prefix: '/settings/ai/training-examples', label: 'Примеры обучения', description: 'Управление обучающими примерами и датасетом.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/settings/training-examples', label: 'API примеров обучения', description: 'Серверные операции для примеров обучения.', category: 'Система', allowed: ['admin'] },
    { prefix: '/settings/notifications', label: 'Уведомления', description: 'Куда уходит каждый тип сообщения: оплаты, планы, сбои системы.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/settings/notifications', label: 'API уведомлений', description: 'Чтение и правка маршрутов уведомлений.', category: 'Система', allowed: ['admin'] },
    { prefix: '/settings/access', label: 'Доступы и права', description: 'Управление ролями и матрицей доступа.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/settings/access', label: 'API доступов и прав', description: 'Серверные операции страницы управления доступом.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/cron/rop-enrich', label: 'Крон: кто эти клиенты', description: 'Обогащение клиентов данными Dadata по ИНН: отрасль, филиалы, статус.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/cron/crm-reconcile-deleted', label: 'Крон: сверка удалённых заказов', description: 'Проверяет, жив ли заказ в RetailCRM, и помечает удалённые.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/cron/rop-relations', label: 'Крон: отношения с клиентами', description: 'Ночной пересчёт снимка отношений с клиентами для утреннего плана.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/cron/production-term', label: 'Крон: срок нового заказа', description: 'Раз в неделю считает загрузку завода по ЦехУспеху и ориентир срока для Василисы.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/cron/tamara-outfit', label: 'Крон: образ дня Тамары', description: 'Ночью выбирает из гардероба, во что Тамара оденется, по сезону, дню недели и погоде.', category: 'Система', allowed: ['admin'] },
    { prefix: '/sales-rop/read-gate', label: 'Чтение разборов', description: 'Кто открыл утренний разбор, когда подтвердил и сколько читал. Повод для разговора, не метрика.', category: 'Управление', allowed: ['admin', 'rop'] },
    { prefix: '/sales-rop/partial-next', label: 'Неполная отработка', description: 'Временное «Дальше» при 2 пунктах из 3: кто, по каким заказам и какого пункта не хватило.', category: 'Управление', allowed: ['admin', 'rop'] },
    { prefix: '/api/sales-rop/partial-next', label: 'API неполной отработки', description: 'Сводка неполных «Дальше» в «Моём дне».', category: 'Управление', allowed: ['admin', 'rop'] },
    { prefix: '/api/read-gate/report', label: 'API отчёта о чтении разборов', description: 'Сводка по прочтению обязательных документов.', category: 'Управление', allowed: ['admin', 'rop'] },
    { prefix: '/read-gate', label: 'Обязательное прочтение', description: 'Документ, который нужно прочитать до начала работы: разбор дня, изменённый регламент.', category: 'Управление', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist', 'buhgalter'] },
    { prefix: '/api/read-gate', label: 'API обязательного прочтения', description: 'Отметка времени чтения и подтверждение прочтения.', category: 'Управление', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist', 'buhgalter'] },
    { prefix: '/settings/sales-rop', label: 'Настройки бота-РОПа', description: 'Нагрузка отдела, нормы дня, пороги напоминаний и тексты бота-РОПа.', category: 'Система', allowed: ['admin', 'rop'] },
    { prefix: '/api/sales-rop/settings', label: 'API настроек бота-РОПа', description: 'Чтение и правка настроек утренних планов и вечернего разбора.', category: 'Система', allowed: ['admin', 'rop'] },
    { prefix: '/api/sales-rop/run', label: 'API ручного прогона бота-РОПа', description: 'Собрать и разослать утренние планы вручную, когда крон не отработал.', category: 'Система', allowed: ['admin', 'rop'] },
    { prefix: '/api/analytics/team-day', label: 'API дня отдела', description: 'Задачи и план/факт дня по каждому менеджеру, заказы в фокусе — для руководителя.', category: 'ОКК', allowed: ['admin', 'rop'] },
    { prefix: '/api/analytics/my-day', label: 'API рабочего дня менеджера', description: 'Очередь действий, план месяца, воронка и показатели менеджера.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/sales-rop/now', label: 'API «Что делать сейчас»', description: 'Текущий заказ менеджера, очередь дня и отметки: план прочитан, недозвон, «не могу сейчас», нужен документ.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager'] },
    { prefix: '/api/training', label: 'API урока «Разговор»', description: 'Разбор своих звонков, подготовка и учебный звонок с ИИ-клиентом менеджера по развитию клиентов; владельцу — допуск и проверка урока.', category: 'ОКК', allowed: ['admin', 'client_dev'] },
    { prefix: '/api/sales-rop/my-review', label: 'API разбора дня', description: 'Последний утренний разбор дня менеджера — перечитать рядом с планом.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager'] },
    { prefix: '/api/sales-rop/my-plan', label: 'API плана на день', description: 'Личный план менеджера на сегодня — тот же, что бот-РОП присылает утром.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/settings/managers', label: 'Менеджеры', description: 'Настройка справочника менеджеров RetailCRM.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/managers', label: 'API менеджеров', description: 'Серверные методы списка и управления менеджерами.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/sync/managers', label: 'API синхронизации менеджеров', description: 'Синхронизация менеджеров с внешними источниками.', category: 'Система', allowed: ['admin'] },
    { prefix: '/settings/statuses/board', label: 'Статусы и переходы', description: 'Свои статусы будущей CRM: группы, порядок, цвет, норматив времени и матрица переходов.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/crm-statuses', label: 'API своих статусов', description: 'Группы, статусы и переходы внутренней CRM.', category: 'Система', allowed: ['admin'] },
    { prefix: '/settings/statuses', label: 'Статусы заказов', description: 'Настройка словаря статусов заказов.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/dictionaries', label: 'API справочников RetailCRM', description: 'Чтение русских названий кодов (типы заказа, магазины, значения полей) для интерфейса.', category: 'Система', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist', 'demo'] },
    { prefix: '/api/statuses', label: 'API статусов заказов', description: 'Каталог статусов: по нему интерфейс показывает русские названия вместо кодов.', category: 'Система', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'demo', 'jurist'] },
    { prefix: '/api/dict/statuses', label: 'API словаря статусов', description: 'Служебные методы словаря статусов.', category: 'Система', allowed: ['admin'] },
    { prefix: '/settings/ui-events', label: 'Где спотыкаются', description: 'Журнал действий в интерфейсе: злые и мёртвые клики, брошенные формы, ошибки, время на экранах.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/settings/ui-events', label: 'API отчёта «Где спотыкаются»', description: 'Сводки журнала действий в интерфейсе.', category: 'Система', allowed: ['admin'] },
    // Запись журнала шлёт браузер любого вошедшего: пишем всех (решение владельца 09.12.2026).
    { prefix: '/api/ui-events', label: 'API журнала действий', description: 'Приём событий интерфейса от браузера: переходы, клики, ошибки. Данных не отдаёт.', category: 'Система', allowed: ['admin', 'okk', 'rop', 'manager', 'jurist', 'logistics', 'logistics_view', 'buhgalter', 'demo'] },
    { prefix: '/settings/qa', label: 'Режим тестировщика', description: 'Проверка вёрстки по голдам: список экранов, панель проверок.', category: 'Система', allowed: ['admin'] },
    { prefix: '/settings/status', label: 'Статус систем', description: 'Мониторинг сервисов и интеграций.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/settings/system-status', label: 'API статуса систем', description: 'Серверные методы экрана статуса систем.', category: 'Система', allowed: ['admin'] },
    { prefix: '/settings/rules', label: 'Правила', description: 'Управление правилами и проверками.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/rules', label: 'API правил', description: 'Серверные методы управления правилами.', category: 'Система', allowed: ['admin'] },
    { prefix: '/settings/ai-tools', label: 'Согласование отмен', description: 'Рабочий экран AI-инструмента согласования.', category: 'Система', allowed: ['admin', 'okk'] },
    { prefix: '/settings/ai', label: 'Настройка промпта', description: 'Управление промптами и AI-настройками.', category: 'Система', allowed: ['admin'] },
    { prefix: '/settings/prompts', label: 'Промпты', description: 'Редактор системных промптов.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/settings/prompts', label: 'API промптов', description: 'Серверные методы управления промптами.', category: 'Система', allowed: ['admin'] },
    { prefix: '/settings/profile', label: 'Личный профиль', description: 'Профиль пользователя и смена пароля.', category: 'Система', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist', 'demo'] },
    { prefix: '/settings', label: 'Раздел настроек', description: 'Общий административный раздел.', category: 'Система', allowed: ['admin'] },
    { prefix: '/settings/templates', label: 'Шаблоны документов и писем', description: 'Печатные формы и шаблоны писем: текст, подстановки, активность.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/settings/view', label: 'API настроек экрана', description: 'Личный состав и порядок колонок списка и полей фильтра.', category: 'Система', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist'] },
    { prefix: '/api/settings/templates', label: 'API шаблонов', description: 'Чтение шаблонов доступно всем, кто работает с заказами; правка — только администратору (проверяется в самом маршруте).', category: 'Система', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/settings', label: 'API настроек', description: 'Серверные маршруты административных настроек.', category: 'Система', allowed: ['admin'] },
    { prefix: '/api/okk/consultant/logs', label: 'Логи консультанта ОКК', description: 'Аудит и trace-логи консультанта.', category: 'ОКК', allowed: ['admin', 'okk', 'rop'] },
    { prefix: '/okk/audit', label: 'Аудит ОКК', description: 'Экран разбора ответов консультанта.', category: 'ОКК', allowed: ['admin', 'okk', 'rop'] },
    { prefix: '/okk/criteria', label: 'Критерии качества', description: 'Управление критериями «Контроля качества» (добавление/редактирование/удаление).', category: 'ОКК', allowed: ['admin'] },
    { prefix: '/okk/lead-catcher', label: 'Ловец Лидов', description: 'Рабочий экран Ловца Лидов.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'demo'] },
    { prefix: '/api/lead-catcher', label: 'API Ловца Лидов', description: 'Серверные API Ловца Лидов.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'demo'] },
    { prefix: '/okk', label: 'Контроль качества', description: 'Основной экран ОКК и оценки заказов.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'demo'] },
    { prefix: '/api/okk', label: 'API ОКК', description: 'Серверные методы экрана контроля качества.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'demo'] },
    { prefix: '/api/orders', label: 'API карточки заказа', description: 'Чтение карточки заказа и её анализ (используется в ОКК и отчётах ЗП).', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'demo'] },
    { prefix: '/analytics/now', label: 'Что делать сейчас', description: 'Мой день по шагам: план дня, затем один заказ за раз, пока не отработан.', category: 'Аналитика', allowed: ['admin', 'okk', 'rop', 'manager'] },
    { prefix: '/analytics', label: 'Мой день', description: 'Рабочий стол менеджера: очередь действий, план месяца, воронка.', category: 'Аналитика', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/analysis', label: 'API аналитики', description: 'Серверные маршруты аналитики.', category: 'Аналитика', allowed: ['admin', 'okk', 'rop'] },
    { prefix: '/legal/knowledge', label: 'Правила юротдела', description: 'Правила, по которым ИИ-юрисконсульт проверяет договоры: что норма, что красная линия.', category: 'Юридический отдел', allowed: ['admin', 'jurist'] },
    { prefix: '/api/legal/knowledge', label: 'API правил юротдела', description: 'Чтение и правка правил проверки договоров.', category: 'Юридический отдел', allowed: ['admin', 'jurist'] },
    { prefix: '/legal', label: 'Исполнительные производства', description: 'Реестр исполнительных производств (ИП ФССП).', category: 'Юридический отдел', allowed: ['admin', 'jurist'] },
    { prefix: '/legal/helpdesk', label: 'Юридический помощник', description: 'Дарья (helpdesk по базе знаний) и загрузка договоров на анализ.', category: 'Юридический отдел', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist'] },
    { prefix: '/legal/claims', label: 'Претензии', description: 'Быстрый переход к рекламациям в веб-версии ЦехУспеха.', category: 'Юридический отдел', allowed: ['admin', 'jurist'] },
    { prefix: '/legal/matters', label: 'Суды', description: 'Реестр дел: претензии, переговоры, суды и взыскание как стадии одного спора.', category: 'Юридический отдел', allowed: ['admin', 'jurist'] },
    { prefix: '/legal/approvals', label: 'Документы на согласовании', description: 'Договоры по заказам: юрист читает, правит и согласовывает.', category: 'Юридический отдел', allowed: ['admin', 'jurist'] },
    { prefix: '/api/legal/contracts/approvals', label: 'API согласования договоров', description: 'Список документов на согласовании и решения юриста.', category: 'Юридический отдел', allowed: ['admin', 'jurist'] },
    { prefix: '/legal/enforcement', label: 'Исполнительные производства', description: 'Карточки ИП ФССП: документы, разбор ботом, связь с платежами.', category: 'Юридический отдел', allowed: ['admin'] },
    { prefix: '/api/legal/enforcement', label: 'API исполнительных производств', description: 'Серверные методы карточек ИП: загрузка документов, разбор, подтверждение полей.', category: 'Юридический отдел', allowed: ['admin'] },
    { prefix: '/api/legal', label: 'API юридического модуля', description: 'Серверные методы юротдела. Только админ и юрист — как и реестр ИП на /legal.', category: 'Юридический отдел', allowed: ['admin', 'jurist'] },
    { prefix: '/api/legal/matters', label: 'API раздела «Суды»', description: 'Серверные методы реестра дел: карточка, журнал событий, связи со стадиями.', category: 'Юридический отдел', allowed: ['admin', 'jurist'] },
    { prefix: '/api/legal/consultant', label: 'API юридического помощника', description: 'Дарья: ответы по базе знаний и ручная эскалация.', category: 'Юридический отдел', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist'] },
    { prefix: '/api/legal/contracts', label: 'API анализа договоров', description: 'Загрузка и разбор договоров (Лев).', category: 'Юридический отдел', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist'] },
    { prefix: '/api/legal/counterparty', label: 'API проверки контрагентов', description: 'Скоринг контрагента (Борис).', category: 'Юридический отдел', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view', 'jurist'] },
    { prefix: '/emails', label: 'Письма', description: 'Вся переписка компании: входящие с общего ящика и письма из CRM.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/api/emails', label: 'API писем', description: 'Общий список писем компании.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    { prefix: '/calls', label: 'Звонки', description: 'Разговоры отдела продаж с записями и расшифровками.', category: 'ОКК', allowed: ['admin', 'okk', 'rop', 'manager', 'logistics', 'logistics_view'] },
    /**
     * Бухгалтер видит деньги целиком, но не трогает их.
     *
     * Правило длиннее родительского перекрывает его, поэтому опасные действия
     * вынесены отдельными строками ВЫШЕ общего /api/salary: закрытие и
     * переоткрытие периода, пересчёт, ставки мотивации и ручная отправка
     * ведомости остаются за админом и РОПом. Решение владельца 07.10.2026:
     * главбуху нужен просмотр, а не управление.
     */
    { prefix: '/api/salary/close', label: 'API закрытия периода ЗП', description: 'Фиксирует расчёт месяца и отправляет ведомость в бухгалтерию. Необратимо без переоткрытия.', category: 'Зарплата', allowed: ['admin', 'rop'] },
    { prefix: '/api/salary/reopen', label: 'API переоткрытия периода ЗП', description: 'Снимает заморозку с закрытого месяца.', category: 'Зарплата', allowed: ['admin'] },
    { prefix: '/api/salary/recalc', label: 'API пересчёта ЗП', description: 'Перезаписывает снимок расчёта за месяц.', category: 'Зарплата', allowed: ['admin', 'rop'] },
    { prefix: '/api/salary/send-to-accounting', label: 'API отправки ведомости', description: 'Ручная отправка расчётной ведомости в чат бухгалтерии.', category: 'Зарплата', allowed: ['admin', 'rop'] },
    { prefix: '/api/salary/config', label: 'API правил мотивации', description: 'Ставки, пороги и коэффициенты — числа, по которым считается ЗП.', category: 'Зарплата', allowed: ['admin', 'rop'] },
    { prefix: '/api/salary/schemes', label: 'API схем мотивации', description: 'Состав блоков схемы и назначение схем менеджерам.', category: 'Зарплата', allowed: ['admin', 'rop'] },
    { prefix: '/api/salary/blocks', label: 'API блоков мотивации', description: 'Каталог бонус-блоков конструктора мотивации.', category: 'Зарплата', allowed: ['admin', 'rop'] },
    { prefix: '/api/salary/plans', label: 'API планов продаж', description: 'Личные планы и план отдела по месяцам.', category: 'Зарплата', allowed: ['admin', 'rop'] },
    { prefix: '/api/salary/grades', label: 'API грейдов', description: 'Уровни менеджеров и политика повышения.', category: 'Зарплата', allowed: ['admin', 'rop'] },
    { prefix: '/api/salary/duty', label: 'API дежурств', description: 'Табель дежурств, из которого считается доплата.', category: 'Зарплата', allowed: ['admin', 'rop'] },
    { prefix: '/salary/settings', label: 'Настройки мотивации', description: 'Конструктор схем, ставки, пороги, планы и грейды.', category: 'Зарплата', allowed: ['admin', 'rop'] },
    { prefix: '/salary/my', label: 'Моя зарплата', description: 'Просмотр собственной зарплаты и разбивки менеджером.', category: 'Зарплата', allowed: ['admin', 'rop', 'manager'] },
    { prefix: '/api/salary/my', label: 'API моей зарплаты', description: 'Чтение собственной зарплаты менеджером.', category: 'Зарплата', allowed: ['admin', 'rop', 'manager'] },
    { prefix: '/api/salary/grade-board', label: 'API рейтинга грейдов', description: 'Грейды отдела, почему они такие, и гонка за грейд в текущем месяце (блок на «Моём дне»).', category: 'Зарплата', allowed: ['admin', 'rop', 'manager'] },
    { prefix: '/api/salary/sim-manager', label: 'API персонального симулятора ЗП', description: 'Срез показателей менеджера для симулятора ЗП (менеджер — только свой).', category: 'Зарплата', allowed: ['admin', 'rop', 'manager'] },
    { prefix: '/salary', label: 'Зарплата', description: 'Ведомость и дашборд ЗП отдела. Закрытие периода и настройки мотивации — отдельными правилами, бухгалтеру они закрыты.', category: 'Зарплата', allowed: ['admin', 'rop', 'buhgalter'] },
    { prefix: '/api/salary', label: 'API зарплаты', description: 'Чтение расчёта ЗП и выгрузка ведомости.', category: 'Зарплата', allowed: ['admin', 'rop', 'buhgalter'] },
    { prefix: '/payments', label: 'Платежи', description: 'Распределение банковских платежей «с точки» по заказам и ручной разбор.', category: 'Финансы', allowed: ['admin', 'rop', 'buhgalter'] },
    { prefix: '/api/payments', label: 'API платежей', description: 'Серверные методы сервиса распределения платежей (список, привязка, разбор).', category: 'Финансы', allowed: ['admin', 'rop', 'buhgalter'] },
    { prefix: '/', label: 'Центр управления', description: 'Главная страница и дашборд офиса.', category: 'Управление', allowed: ['admin', 'okk', 'rop'] },
    { prefix: '/admin', label: 'Раздел admin', description: 'Прочие административные страницы.', category: 'Система', allowed: ['admin'] },
];

/**
 * «Менеджер по развитию клиентов» (решение владельца 13.12.2026) ходит туда
 * же, куда менеджер ОП: свои клиенты, заказы, звонки, письма, «Мой день»,
 * своя зарплата. Поэтому роль добавляется ко всякому правилу, открытому
 * менеджеру, — и новое правило для менеджера сразу открыто и ей. Зарплата
 * других, настройки и Штаб менеджеру закрыты — значит, закрыты и ей.
 */
export const DEFAULT_ROUTE_RULES: RouteRule[] = BASE_ROUTE_RULES.map((rule) =>
    rule.allowed.includes('manager') && !rule.allowed.includes('client_dev')
        ? { ...rule, allowed: [...rule.allowed, 'client_dev'] }
        : rule,
);

export function normalizeAllowedRoles(input: unknown): AppRole[] {
    if (!Array.isArray(input)) return ['admin'];
    const unique = Array.from(new Set(input.filter((item): item is AppRole => isAppRole(item))));
    return unique.length > 0 ? unique : ['admin'];
}

export function isAppRole(value: unknown): value is AppRole {
    return typeof value === 'string' && APP_ROLES.includes(value as AppRole);
}

export function hasRole(role: AppRole | null | undefined, allowed: AppRole[]): boolean {
    return Boolean(role && allowed.includes(role));
}

export function hasAnyRole(session: AppSession | null | undefined, allowed: AppRole[]): boolean {
    return hasRole(session?.user?.role, allowed);
}

/**
 * Роли, которым разрешено только смотреть. Запись (POST/PUT/PATCH/DELETE) для
 * них закрыта на входе — решение владельца 05.10.2026 про кладовщика: «роль
 * такую же, как у Ларисы, но только чтение».
 *
 * Проверять это в каждом обработчике нельзя — забудется в первом же новом;
 * поэтому запрет стоит один раз в middleware.
 */
export const READ_ONLY_ROLES: AppRole[] = ['logistics_view', 'demo'];

/**
 * Запись, которая не меняет данных: журнал действий в интерфейсе. Роли «только
 * просмотр» её слать можно — иначе их действия выпадут из отчёта
 * «Где спотыкаются» (решение владельца 09.12.2026: пишем всех).
 */
export const READ_ONLY_WRITE_ALLOWED = ['/api/ui-events'];

export function isReadOnlyWriteAllowed(pathname: string): boolean {
    return READ_ONLY_WRITE_ALLOWED.some((route) => pathname === route || pathname.startsWith(`${route}/`));
}

export function isReadOnlyRole(role: AppRole | null | undefined): boolean {
    return Boolean(role && READ_ONLY_ROLES.includes(role));
}

export function getDefaultPathForRole(role: AppRole | null | undefined): string {
    // Менеджер начинает день со своего рабочего стола: что делать сейчас, а не
    // с таблицы качества (решение владельца 01.10.2026).
    if (role === 'manager' || role === 'client_dev') return '/analytics';
    if (role === 'rop') return '/okk';
    if (role === 'okk') return '/okk';
    if (role === 'demo') return '/okk';
    if (role === 'jurist') return '/legal';
    // Бухгалтер начинает с платежей — это его ежедневная работа.
    if (role === 'buhgalter') return '/payments';
    // Логистика начинает с заказов: отгрузка и доставка живут там.
    if (role === 'logistics' || role === 'logistics_view') return '/orders';
    return '/';
}

export function getAllowedRolesForPathFromRules(pathname: string, rules: RouteRule[]): AppRole[] | null {
    const matchedRule = rules
        .filter((rule) => pathname === rule.prefix || pathname.startsWith(`${rule.prefix}/`))
        .sort((left, right) => right.prefix.length - left.prefix.length)[0];

    return matchedRule?.allowed || null;
}

export function getAllowedRolesForPath(pathname: string): AppRole[] | null {
    return getAllowedRolesForPathFromRules(pathname, DEFAULT_ROUTE_RULES);
}

export function canAccessPathWithRules(role: AppRole | null | undefined, pathname: string, rules: RouteRule[]): boolean {
    if (isServiceRoute(pathname)) return true;

    const allowed = getAllowedRolesForPathFromRules(pathname, rules);
    if (!allowed) return true;
    return hasRole(role, allowed);
}

export function canAccessPath(role: AppRole | null | undefined, pathname: string): boolean {
    return canAccessPathWithRules(role, pathname, DEFAULT_ROUTE_RULES);
}

export function isManager(role: AppRole | null | undefined): boolean {
    return role === 'manager' || role === 'client_dev';
}