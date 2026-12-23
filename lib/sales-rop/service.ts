import { isPlanGated } from '@/lib/training/talk';
import { chunks, lastLetters, readAllPages, withoutReply } from '@/lib/sales-rop/mail-unanswered';
import { supabase } from '@/utils/supabase';
import { ensureLeadShares } from '@/lib/own-crm/lead-shares';
import { loadMonthFacts, revenueNoVatForOrders } from '@/lib/salary/month-fact';
import { loadStatusDirectory } from '@/lib/own-crm/status-code';
import { touchClosesTask } from '@/lib/sales-rop/touch-rules';
import { logError } from '@/lib/error-monitor';
import { planAllowedForManager } from '@/lib/read-gate/service';
import { PRESALE_STATUSES, buildPlan, dayCapacity, longPlayRoom, ownTasks, purchases, taskKey, taskRow } from '@/lib/sales-rop/rules';
import {
    applyChiefDecision,
    applyChiefPostpones,
    decideDay,
    logChiefDecision,
    type ChiefContext,
    type ChiefResult,
} from '@/lib/sales-rop/chief';
import { loadTaskMemory } from '@/lib/sales-rop/memory';
import { absenceOn, absentToday, loadAbsences, nextAbsence, type Absence } from '@/lib/sales-rop/absences';
import { lastWeek, loadWeek } from '@/lib/sales-rop/load-review';
import { listBlocks } from '@/lib/salary/blocks/registry';
import { adviseTask, clientKeyForOrder } from '@/lib/sales-rop/task-advisor';
import { loadAnnaSummaries } from '@/lib/sales-rop/anna';
import { computeTaskResults } from '@/lib/sales-rop/task-result';
import type { PresaleOrder, Task, Thresholds } from '@/lib/sales-rop/rules';
import {
    formatCallDay,
    formatContactDates,
    formatDiscipline,
    formatEvening,
    formatEveningHeader,
    formatMorning,
    firstNameOf,
    formatOwnerReport,
    formatPersonalPlan,
    signed,
} from '@/lib/sales-rop/format';
import { sendNotification } from '@/lib/notify/send';
import { formatMissedStats, missedDayStats } from '@/lib/sales-rop/missed-calls';
import type { NotifyContext } from '@/lib/notify/route';
import type { OwnerRow, TaskAdviceLine } from '@/lib/sales-rop/format';
import { editOrder } from '@/lib/own-crm/edit-order';
import { analyzeClient } from '@/lib/sales-rop/analyst';
import { appendRopNote } from '@/lib/sales-rop/crm-note';
import { reviewCallDay } from '@/lib/sales-rop/call-review';
import { applyRefusals, formatRefusals } from '@/lib/sales-rop/refusal';
import { applyNoContact, findNoContact } from '@/lib/sales-rop/no-contact';
import { generateGreeting } from '@/lib/sales-rop/greeting';
import { loadClientDevReport, type ClientDevReportRow } from './client-dev-report';
import { arrangeClientDevPlan, clientDevNormForDay, parseClientDevRamp, parseClientDevStarts } from '@/lib/sales-rop/client-dev-plan';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';
import { loadDevLeftovers } from '@/lib/sales-rop/now';
import type { EveningRow } from '@/lib/sales-rop/format';
import { isWorkingDay, loadWorkCalendar } from '@/lib/sales-rop/workdays';

// Сборка и отправка утреннего плана и вечернего разбора.
//
// Чат и бот берутся те же, в которые уже уходят оплаты: отдел продаж живёт в
// одном чате, и заводить второй — верный способ, чтобы половину сообщений
// никто не читал.

// Адрес ОКК: заказ из сообщения бота открывается в нашей карточке.
const CRM_BASE = (process.env.NEXT_PUBLIC_APP_URL || 'https://okk.zmksoft.com').replace(/\/$/, '');

export type Settings = Thresholds & {
    chatId: string;
    enabled: boolean;
    monthPlan: number;
    /** На сколько поднята нагрузка относительно базовых норм. 1 — как заведено. */
    loadFactor: number;
    /** Сколько напоминаний о клиенте (а не о сделке) давать в день. */
    clientTouchPerDay: number;
    setCrmDate: boolean;
    /** Писать ли рекомендацию РОПа в комментарий карточки заказа. */
    writeCrmNotes: boolean;
    /** Кого звать, когда менеджер заказа уволен или без ника. */
    orphanTelegram: string;
    morningGreeting: string;
    morningFarewell: string;
    /** Сочинять ли приветствие каждому и каждый день заново. */
    greetingAi: boolean;
    /**
     * Кому слать планы. Пусто — всем, у кого нашлись задачи, включая уволенных
     * (их заказы уходят владельцу). Список нужен, чтобы утренняя рассылка была
     * разговором с отделом продаж, а не с половиной компании.
     */
    planManagerIds: number[];
    /**
     * Статусы, по которым менеджера не дёргаем. Тендер из его рук вышел:
     * предложение отправлено, дальше решает заказчик по своим срокам.
     */
    excludedStatuses: string[];
    deliverPlansToDm: boolean;
    summaryToGroup: boolean;
    /** Разбирать ли расшифровки звонков в вечернем отчёте. */
    reviewCalls: boolean;
    /** Откладывать ли клиента, когда в разговоре прозвучал отказ. */
    refusalRule: boolean;
    /** На сколько откладываем «сейчас не нужно» и «в этом году не нужно». */
    refusalSeasonDays: number;
    refusalYearDays: number;
    /** Личный чат владельца и выключатель его отчёта. */
    ownerChatId: string;
    /** Слать ли владельцу копию каждого утреннего плана. */
    ownerCopyMorning: boolean;
    /** Возвращать ли в план заказы, закрытые без разговора с клиентом. */
    cancelReturnEnabled: boolean;
    /** С какой даты закрытые заказы возвращаются: хвост разбирается руками. */
    cancelReturnSince: string;
    /** Сколько таких заказов возвращать одному человеку за день. */
    cancelReturnPerDay: number;
    ownerReport: boolean;
    /** Норма разговоров в день, минут. */
    talkMinutesTarget: number;
    /** Норма состоявшихся разговоров в день, одна на всех. */
    talksTarget: number;
    /** Норма писем по заказам в день; 0 — не задана. */
    lettersTarget: number;
    /** Рабочие часы по заводскому времени — для «плана на сейчас». */
    workdayStartHour: number;
    workdayEndHour: number;
    /**
     * Куда отдел идёт вдолгую — словами владельца.
     *
     * Задача РОПа двойная: выполнить план месяца и вести к стратегической цели.
     * Первое считается из планов мотивации, второе до сих пор жило только в
     * комментариях кода — а цель, которой нет в настройках, не читает никто.
     */
    strategicGoal: string;
    /** День выбирает ИИ-РОП, а не код. */
    chiefEnabled: boolean;
    /** Решает, но людям уходит план по правилам: два решения сравниваются вслепую. */
    chiefShadow: boolean;
    /** Во сколько раз пул кандидатов шире нормы дня. */
    chiefPoolFactor: number;
    /** Окно памяти: за сколько дней РОП видит прошлые попытки по этой работе. */
    chiefMemoryDays: number;
    /** Насколько далеко РОПу позволено отложить клиента. */
    chiefMaxPostponeDays: number;
    devPerDay: number;
    /** Норма дня менеджера по развитию клиентов (роль client_dev). */
    clientDevTasksPerDay: number;
    /** Сколько дней после звонка или письма клиента не отдавать менеджеру развития. */
    clientDevTouchDays: number;
    /** Даты выхода менеджеров развития: «139:2026-12-14». */
    clientDevStarts: Map<number, string>;
    /** Выход на мощность: норма по неделям от даты выхода. */
    clientDevRamp: number[];
    devMinOrders: number;
    devMinDays: number;
    devMaxDays: number;
    /** Показывать ли подсказку модели в блоке развития. */
    devInsightEnabled: boolean;
    /** Писать ли по каждой задаче, что сделать, почему и что предложить. */
    taskAdviceEnabled: boolean;
    disciplineDays: number;
    disciplineWarnPct: number;
    /** Конвейер: ночная парковка заявок в пул и выдача пачками. */
    queueEnabled: boolean;
    queuePoolManagerId: number;
    queueBatchSize: number;
    /** Кому включён конвейер. Пустой список — всем из плана. */
    queueManagerIds: number[];
};

export async function loadSettings(): Promise<Settings> {
    const { data, error } = await supabase.from('sales_rop_settings').select('key, value');
    if (error) throw new Error(error.message);
    const map = new Map((data ?? []).map((r: any) => [r.key, r.value]));
    const num = (key: string, fallback: number) => {
        const v = Number(map.get(key));
        return Number.isFinite(v) ? v : fallback;
    };

    /**
     * Множитель нагрузки: 1.05 — это «всем на 5% больше», не трогая остальные
     * настройки. Норма дня и лимит наших задач — целые числа, поэтому проценты
     * нужны отдельной ручкой: поднимать 12 → 13 → 14 руками значит каждый раз
     * шагать на 8%, а отдел растёт мельче.
     *
     * Держим в разумных границах: ноль или отрицательное значение обнулило бы
     * планы, а десятикратное завалило бы людей списком, который не сделать.
     */
    const rawFactor = num('load_factor', 1);
    const loadFactor = Math.min(2, Math.max(0.5, rawFactor));
    const scaled = (key: string, fallback: number) => Math.max(1, Math.round(num(key, fallback) * loadFactor));

    return {
        // Пустая настройка означает «шли туда же, куда оплаты», а не «молчи»:
        // отдельный чат для плана продаж пока не нужен.
        chatId: String(map.get('telegram_chat_id') || process.env.TELEGRAM_PAYMENTS_CHAT_ID || ''),
        enabled: String(map.get('enabled') ?? 'true') === 'true',
        tasksPerManager: scaled('tasks_per_manager', 7),
        invoiceStaleDays: num('invoice_stale_days', 2),
        dealStaleDays: num('deal_stale_days', 3),
        bigDealAmount: num('big_deal_amount', 1_000_000),
        bigDealSilenceDays: num('big_deal_silence_days', 7),
        freshOverdueDays: num('fresh_overdue_days', 30),
        dailyTarget: scaled('daily_target_tasks', 12),
        minAlways: num('min_always_tasks', 3),
        coldPerDay: num('cold_per_day', 2),
        monthPlan: num('month_plan', 13_000_000),
        loadFactor,
        clientTouchPerDay: num('client_touch_per_day', 2),
        setCrmDate: String(map.get('set_crm_contact_date') ?? 'true') === 'true',
        writeCrmNotes: String(map.get('write_crm_notes') ?? 'true') === 'true',
        orphanTelegram: String(map.get('orphan_telegram') || ''),
        morningGreeting: String(map.get('morning_greeting') || ''),
        morningFarewell: String(map.get('morning_farewell') || ''),
        greetingAi: String(map.get('greeting_ai') ?? 'false') === 'true',
        deliverPlansToDm: String(map.get('deliver_plans_to_dm') ?? 'true') === 'true',
        summaryToGroup: String(map.get('summary_to_group') ?? 'true') === 'true',
        reviewCalls: String(map.get('review_calls') ?? 'true') === 'true',
        refusalRule: String(map.get('refusal_rule') ?? 'true') === 'true',
        refusalSeasonDays: num('refusal_season_days', 120),
        refusalYearDays: num('refusal_year_days', 365),
        ownerChatId: String(map.get('owner_chat_id') || ''),
        // Копия утренних планов владельцу. По умолчанию включена: реагировать
        // на слабый план надо утром, а не вечером по отчёту, когда день прошёл.
        ownerCopyMorning: String(map.get('owner_copy_morning') ?? 'true') === 'true',
        cancelReturnEnabled: String(map.get('cancel_return_enabled') ?? 'true') === 'true',
        cancelReturnSince: String(map.get('cancel_return_since') || ''),
        cancelReturnPerDay: num('cancel_return_per_day', 3),
        ownerReport: String(map.get('owner_report') ?? 'true') === 'true',
        talkMinutesTarget: num('talk_minutes_target', 120),
        talksTarget: num('talks_target', 35),
        lettersTarget: num('letters_target', 0),
        workdayStartHour: num('workday_start_hour', 9),
        workdayEndHour: num('workday_end_hour', 18),
        excludedStatuses: String(map.get('plan_excluded_statuses') || '')
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean),
        planManagerIds: String(map.get('plan_manager_ids') || '')
            .split(',')
            .map((x) => Number(x.trim()))
            .filter((x) => Number.isFinite(x) && x > 0),
        devPerDay: num('dev_per_day', 2),
        clientDevTasksPerDay: num('client_dev_tasks_per_day', 15),
        clientDevTouchDays: num('client_dev_touch_days', 60),
        clientDevStarts: parseClientDevStarts(map.get('client_dev_start_dates')),
        clientDevRamp: parseClientDevRamp(map.get('client_dev_ramp') ?? '25,50,75,90'),
        devMinOrders: num('dev_min_orders', 2),
        devMinDays: num('dev_min_days', 30),
        devMaxDays: num('dev_max_days', 540),
        devInsightEnabled: String(map.get('dev_insight_enabled') ?? 'false') === 'true',
        // Совет по каждой задаче. Включён по умолчанию: без него строка плана
        // не говорит менеджеру ничего, чего он не знает, и список разгребают.
        taskAdviceEnabled: String(map.get('task_advice_enabled') ?? 'true') === 'true',
        // ИИ-РОП: день выбирает модель, а не код. Выключен по умолчанию —
        // включается осознанно, после теневого прогона.
        strategicGoal: String(map.get('strategic_goal') || ''),
        chiefEnabled: String(map.get('chief_enabled') ?? 'false') === 'true',
        // Теневой режим: РОП решает и решение пишется в журнал, но людям уходит
        // план по правилам. Так два решения сравниваются на живых данных, ничем
        // не рискуя.
        chiefShadow: String(map.get('chief_shadow') ?? 'true') === 'true',
        // Во сколько раз пул шире нормы дня: РОП должен выбирать, а не
        // соглашаться с тем, что код уже отрезал.
        chiefPoolFactor: num('chief_pool_factor', 3),
        chiefMemoryDays: num('chief_memory_days', 30),
        chiefMaxPostponeDays: num('chief_max_postpone_days', 120),
        disciplineDays: num('discipline_days', 7),
        disciplineWarnPct: num('discipline_warn_pct', 80),
        queueEnabled: String(map.get('queue_enabled') ?? 'false') === 'true',
        queuePoolManagerId: num('queue_pool_manager_id', 102),
        queueBatchSize: num('queue_batch_size', 2),
        queueManagerIds: String(map.get('queue_manager_ids') || '')
            .split(',')
            .map((x) => Number(x.trim()))
            .filter((x) => Number.isFinite(x) && x > 0),
    };
}

/** Заказы, которые ещё могут стать деньгами. Мёртвые статусы сюда не попадают. */
/**
 * Личные множители нагрузки.
 *
 * Общий коэффициент поднимал нагрузку всему отделу разом, а люди разные: одной
 * можно добавить, у другой день и так полный. Пусто в колонке — работает общий.
 */
export async function loadManagerFactors(): Promise<Map<number | null, number>> {
    const { data, error } = await supabase
        .from('sales_rop_manager')
        .select('manager_id, load_factor')
        .eq('is_active', true);
    if (error) throw new Error(error.message);
    const map = new Map<number | null, number>();
    for (const row of ((data ?? []) as any[])) {
        if (row.load_factor === null || row.load_factor === undefined) continue;
        const v = Number(row.load_factor);
        if (Number.isFinite(v)) map.set(Number(row.manager_id), v);
    }
    return map;
}

export async function loadPresaleOrders(): Promise<
    Array<PresaleOrder & { managerName: string; telegram: string; site: string; managerActive: boolean }>
> {
    const { data, error } = await supabase.rpc('sales_rop_presale_orders');
    if (error) throw new Error(error.message);
    return (data ?? []).map((r: any) => ({
        orderId: Number(r.order_id),
        number: String(r.number ?? ''),
        client: r.client ?? '',
        statusCode: r.status_code,
        statusName: r.status_name ?? r.status_code,
        amount: Number(r.amount ?? 0),
        managerId: r.manager_id === null ? null : Number(r.manager_id),
        contactDate: r.contact_date,
        lastTouchAt: r.last_touch_at,
        managerName: r.manager_name || 'без менеджера',
        telegram: r.telegram_username || '',
        site: r.site || '',
        managerActive: Boolean(r.manager_active),
    }));
}

/**
 * Имена и ники менеджеров — из справочника, а не из выборки заказов.
 *
 * 02.09.2026 тяжёлый запрос по заказам упал по таймауту, и весь отдел в отчёте
 * стал «без менеджера»: имена жили только в нём. Справочник — сорок строк, он
 * не падает, и имя человека не должно зависеть от того, собрались ли его сделки.
 */
async function loadManagerNames(): Promise<Map<number, { name: string; tg: string }>> {
    const { data } = await supabase.from('managers').select('id, first_name, last_name, raw_data');
    const out = new Map<number, { name: string; tg: string }>();
    for (const m of (data ?? []) as any[]) {
        const name = [m.last_name, m.first_name].filter(Boolean).join(' ').trim();
        if (name) out.set(Number(m.id), { name, tg: String(m.raw_data?.telegram_username ?? '') });
    }
    return out;
}

/** Личные чаты менеджеров: заполняются, когда человек сам напишет боту. */
async function loadDirectChats(): Promise<Map<number, string>> {
    const { data } = await supabase
        .from('sales_rop_manager')
        .select('manager_id, telegram_chat_id')
        .not('telegram_chat_id', 'is', null);
    return new Map(((data ?? []) as any[]).map((r) => [Number(r.manager_id), String(r.telegram_chat_id)]));
}

/**
 * Отправка по ТИПУ сообщения: куда уедет план или сводка, решают настройки
 * маршрутов (lib/notify), а не это место в коде. Личный план — в личку менеджеру,
 * сводка — в общий чат; поменять это можно в интерфейсе, не трогая код.
 */
async function sendTyped(code: string, text: string, ctx: NotifyContext = {}): Promise<void> {
    await sendNotification(code, text, ctx);
}

/**
 * Отправка, которая не уносит с собой всю рассылку.
 *
 * Один нерабочий адресат (заблокировал бота, сменил чат, слишком длинный текст)
 * не должен оставлять без плана остальной отдел. Провал не прячем: он вернётся
 * строкой и попадёт владельцу.
 */
async function sendTypedSafe(
    code: string,
    text: string,
    who: string,
    failures: string[],
    ctx: NotifyContext = {},
): Promise<void> {
    try {
        await sendNotification(code, text, ctx);
    } catch (e: any) {
        failures.push(`${who}: ${String(e?.message ?? e).slice(0, 160)}`);
    }
}

/**
 * Клиенты, у которых прямо сейчас есть заявка в рабочем статусе.
 *
 * Требование владельца 28.10.2026: прежде чем дать задание «напомнить о себе»
 * или «предложить ещё», надо посмотреть, нет ли у этого клиента живой заявки.
 * Если есть — разговор идёт по ней, а не по тому, что он покупал год назад;
 * два повода в один день читаются как спам, и человек перестаёт читать оба.
 *
 * Берём готовый ночной снимок отношений (`has_open_deal` считается по
 * `status_settings.is_working`, как и план) — считать это заново по заказам
 * значит ещё один тяжёлый проход по базе в утреннем прогоне.
 *
 * Ключ клиента в снимке — ИНН либо «cust:<id карточки>», а у кандидатов на
 * развитие — ИНН либо «cid:<id карточки>». Это один и тот же клиент, поэтому
 * в множество кладём оба написания.
 */
async function loadClientsWithOpenDeal(): Promise<Set<string>> {
    const keys = new Set<string>();
    // REST отдаёт не больше тысячи строк за запрос и молчит об этом. Клиентов с
    // живой заявкой сейчас пятьсот, но тихо потерять половину проверки, когда
    // их станет больше тысячи, нельзя — читаем страницами до конца.
    const PAGE = 1000;

    for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
            .from('sales_client_relation')
            .select('client_key')
            .eq('has_open_deal', true)
            .range(from, from + PAGE - 1);

        // Снимок не поднялся — развитие не отменяем: план без развития хуже,
        // чем план, где у части клиентов повод выбран не лучший.
        if (error) break;

        const rows = (data ?? []) as any[];
        for (const row of rows) {
            const key = String(row.client_key ?? '');
            if (!key) continue;
            keys.add(key);
            if (key.startsWith('cust:')) keys.add(`cid:${key.slice(5)}`);
        }

        if (rows.length < PAGE) break;
    }

    return keys;
}

/**
 * Карточки клиентов, у которых есть живая заявка.
 *
 * Ключ клиента — ИНН, а одна карточка может держать несколько юрлиц. «Бест
 * Техсервис» (10.12.2026): в карточке ООО «Бест Техсервис» и ООО «ЛК Спектр»,
 * живая заявка №54688 без ИНН, а бот по ИНН её не видел и давал два задания
 * «напомнить о себе» в тот же день. Решение владельца: при живой заявке
 * развития нет — сверяем ещё и по карточке.
 */
async function openDealCards(clientsWithOpenDeal: Set<string>): Promise<Set<number>> {
    const cards = new Set<number>();
    const inns: string[] = [];
    for (const key of Array.from(clientsWithOpenDeal)) {
        const m = /^(?:cid|cust):(\d+)$/.exec(key);
        if (m) cards.add(Number(m[1]));
        else if (/^\d{10,12}$/.test(key)) inns.push(key);
    }
    // ИНН — в карточку, частями: длинный список в адресе REST не пролезает.
    for (let i = 0; i < inns.length; i += 200) {
        const { data } = await supabase.from('clients').select('id').in('inn', inns.slice(i, i + 200));
        for (const row of (data ?? []) as any[]) cards.add(Number(row.id));
    }
    return cards;
}

function dropCardsWithOpenDeal(tasks: Task[], cards: Set<number>): Task[] {
    return tasks.filter((t) => !(t.clientCardId && cards.has(Number(t.clientCardId))));
}

/**
 * Задачи на развитие клиента: кому что ещё можно продать.
 *
 * Цель — 300 постоянных клиентов со средним чеком 3 млн в год, и достигается она
 * не потоком заявок, а базой: клиент, третий год берущий один и тот же шкаф, —
 * это недоработанный клиент, а не лояльный.
 *
 * Предлагаем только то, что в этой же сфере деятельности уже покупают другие:
 * назвать клиенту товар, которого мы не делаем, хуже, чем не позвонить.
 */
async function loadDevelopmentTasks(
    settings: Settings,
    plannedOrderIds: Set<number>,
    /** Сколько задач не хватает каждому до нормы дня. */
    shortfallByManager: Map<number | null, number>,
    /** Клиенты с живой заявкой: по ним разговор идёт по заявке. */
    clientsWithOpenDeal: Set<string>,
): Promise<Task[]> {
    const { data, error } = await supabase.rpc('sales_dev_candidates', {
        p_min_orders: settings.devMinOrders,
        p_min_days_since: settings.devMinDays,
        p_max_days_since: settings.devMaxDays,
    });
    if (error) throw new Error(error.message);

    const byManager = new Map<number | null, Task[]>();
    const rows = ((data ?? []) as any[])
        .filter((r) => Array.isArray(r.suggest_categories) && r.suggest_categories.length > 0)
        .sort((a, b) => Number(b.total_amount) - Number(a.total_amount));

    for (const r of rows) {
        const managerId = r.manager_id === null ? null : Number(r.manager_id);
        const list = byManager.get(managerId) ?? [];

        // Обычно развитие идёт малой дозой сверх плана. Но если у менеджера
        // кончились живые заказы — а такое бывает, когда его портфель это
        // тендеры, — день добирается клиентами на обзвон: пустой день хуже, чем
        // работа вдолгую.
        // Как и с остывшими: день полон — развитие подождёт до завтра.
        const room = shortfallByManager.get(managerId) ?? 0;
        if (room === 0) continue;
        const need = Math.max(settings.devPerDay, room);
        if (list.length >= need) continue;

        const orderId = Number(r.last_order_id);
        // Один заказ — одна строка в плане: если по нему уже есть срочная
        // задача, развитие подождёт до следующего дня.
        if (plannedOrderIds.has(orderId)) continue;
        // И одна строка на клиента: есть живая заявка — работают по ней.
        if (clientsWithOpenDeal.has(String(r.client_key ?? ''))) continue;

        const own = (r.own_categories ?? []).filter((c: string) => c !== 'Прочее' && c !== 'Доставка');
        // Второй слой: модель читает досье клиента — покупки, комментарии
        // менеджеров, расшифровки звонков — и говорит, о чём разговаривать.
        // Код к этому моменту уже решил, КОГО трогать; модель отвечает только на
        // вопрос О ЧЁМ, и её молчание плана не ломает.
        //
        // Выключено настройкой, пока модель не знает продукт: на первом прогоне
        // она советовала предложить фланцы клиенту, купившему сушильные шкафы, —
        // формально это соседняя категория, а по делу вещи из разных миров.
        // Совет, выдающий незнание товара, роняет доверие ко всему сообщению.
        const insight = settings.devInsightEnabled ? await analyzeClient(r.client_key).catch(() => null) : null;

        list.push({
            orderId,
            number: String(r.last_order_number ?? ''),
            client: r.client_name ?? '',
            statusCode: 'development',
            statusName: 'Развитие',
            amount: Number(r.total_amount ?? 0),
            managerId,
            reasonCode: 'development',
            reasonText:
                `${purchases(Number(r.orders_count))} на ${Math.round(Number(r.total_amount)).toLocaleString('ru-RU')} ₽, ` +
                `последняя ${r.days_since} дн назад. Берёт: ${own.join(', ') || 'не разобрано'}. ` +
                `В сфере «${r.sphere_name}» такие клиенты берут ещё: ${(r.suggest_categories ?? []).join(', ')}` +
                (insight
                    ? `\n   💡 ${insight.opportunity}` +
                      (insight.talkTrack ? `\n   Начать так: ${insight.talkTrack}` : '') +
                      (insight.evidence ? `\n   Основание: ${insight.evidence}` : '') +
                      (insight.caution ? `\n   Осторожно: ${insight.caution}` : '')
                    : ' — спросить, нужно ли'),
            weight: Number(r.total_amount ?? 0),
        });
        byManager.set(managerId, list);
    }

    const result = Array.from(byManager.values()).flat();
    await attachClientCards(result.map((t) => [t, t.orderId]));
    return dropCardsWithOpenDeal(result, await openDealCards(clientsWithOpenDeal));
}

/**
 * Обзвон базы: клиенты, которые покупали и давно молчат.
 *
 * Берётся только когда день не набрался ничем другим. Это не «работа ради
 * работы»: у менеджера с сухим портфелем выбор между пустым днём и разговором с
 * бывшим клиентом — а второе иногда возвращает заказ.
 */
async function loadReactivationTasks(
    settings: Settings,
    plannedOrderIds: Set<number>,
    shortfallByManager: Map<number | null, number>,
    clientsWithOpenDeal: Set<string>,
): Promise<Task[]> {
    const need = Array.from(shortfallByManager.entries()).filter(([, n]) => n > 0);
    if (need.length === 0) return [];

    const { data, error } = await supabase.rpc('sales_dev_candidates', {
        p_min_orders: 1,
        p_min_days_since: settings.devMaxDays,
        p_max_days_since: 1200,
    });
    if (error) return [];

    const byManager = new Map<number | null, Task[]>();
    const rows = ((data ?? []) as any[]).sort((a, b) => Number(b.total_amount) - Number(a.total_amount));

    for (const r of rows) {
        const managerId = r.manager_id === null ? null : Number(r.manager_id);
        const want = shortfallByManager.get(managerId) ?? 0;
        if (want <= 0) continue;

        const list = byManager.get(managerId) ?? [];
        if (list.length >= want) continue;

        const orderId = Number(r.last_order_id);
        if (plannedOrderIds.has(orderId)) continue;
        // Живая заявка у клиента — звонить «давно не покупали» незачем.
        if (clientsWithOpenDeal.has(String(r.client_key ?? ''))) continue;

        list.push({
            orderId,
            number: String(r.last_order_number ?? ''),
            client: r.client_name ?? '',
            statusCode: 'reactivation',
            statusName: 'Обзвон базы',
            amount: Number(r.total_amount ?? 0),
            managerId,
            reasonCode: 'reactivation',
            reasonText:
                `${purchases(Number(r.orders_count))} на ${Math.round(Number(r.total_amount)).toLocaleString('ru-RU')} ₽, ` +
                `последняя ${r.days_since} дн назад. Позвонить, узнать планы`,
            weight: Number(r.total_amount ?? 0),
        });
        byManager.set(managerId, list);
    }

    const result = Array.from(byManager.values()).flat();
    await attachClientCards(result.map((t) => [t, t.orderId]));
    return dropCardsWithOpenDeal(result, await openDealCards(clientsWithOpenDeal));
}

/**
 * Кому пора напомнить о себе.
 *
 * Читает готовый снимок отношений: считать историю касаний по всей базе в
 * утреннем прогоне нельзя, это минуты. Снимок пересчитывается ночью.
 *
 * Задача привязана к последнему заказу клиента — просто чтобы менеджеру было с
 * чего начать разговор и куда нажать. Повод при этом не в заказе, а в клиенте.
 *
 * Клиентов с живой заявкой здесь отсеивает сама выборка базы (`NOT
 * has_open_deal` в `sales_client_touch_candidates`) — проверка «нет ли на этом
 * клиенте заявок в рабочих статусах» для этого блока уже сделана, второй раз в
 * коде её не повторяем. У развития и обзвона базы такой проверки в SQL нет, им
 * множество `loadClientsWithOpenDeal()` передаётся явно.
 */
/**
 * Заказы, закрытые без разговора с клиентом, — обратно в план.
 *
 * Не напоминание, а возврат в работу: заказ выпадет из плана только после
 * разговора с клиентом. За шестьдесят дней так — молча — закрыли половину
 * отменённых заказов, а это потерянные клиенты, о которых мы даже не знаем,
 * почему они ушли. Механизм согласования отмен уже есть; здесь мы лишь не даём
 * заказу проскочить его без единого разговора.
 *
 * Порог даты обязателен. В «Согласовании отмены» висит около 1800 заказов, и
 * вернуть их разом значит завалить отдел списком, который не сделать, —
 * а заодно похоронить саму идею. Берём только закрытые начиная с даты запуска;
 * хвост разбирается отдельно, и дата сдвигается по мере разбора.
 */
async function loadSilentCancelTasks(settings: Settings, today: string): Promise<Task[]> {
    if (!settings.cancelReturnEnabled || settings.cancelReturnPerDay <= 0) return [];
    if (!settings.cancelReturnSince) return [];

    const cancelNames = new Map<string, string>();
    for (const row of await loadStatusDirectory({ withInactive: true })) {
        if (!/отмен|купили в другом/i.test(row.name)) continue;
        // Заказ может лежать и под старым кодом — подписываем оба.
        for (const code of [row.code, row.externalCode].filter(Boolean) as string[]) {
            cancelNames.set(code, row.name);
        }
    }
    if (cancelNames.size === 0) return [];

    // Когда заказ попал в отменный статус — по истории, а не по updated_at:
    // карточку трогают и после закрытия, и дата правки это не дата решения.
    const { data: moved } = await supabase
        .from('order_history_log')
        .select('retailcrm_order_id, new_value, occurred_at')
        .eq('field', 'status')
        .gte('occurred_at', `${settings.cancelReturnSince}T00:00:00.000Z`)
        .order('occurred_at', { ascending: false })
        .limit(2000);

    const closedAt = new Map<number, { at: string; statusName: string }>();
    for (const row of ((moved ?? []) as any[])) {
        const code = typeof row.new_value === 'object' ? row.new_value?.code : String(row.new_value ?? '').replace(/"/g, '');
        const name = cancelNames.get(String(code));
        if (!name) continue;
        const id = Number(row.retailcrm_order_id);
        // Берём самое свежее закрытие: заказ могли открыть и закрыть дважды.
        if (!closedAt.has(id)) closedAt.set(id, { at: String(row.occurred_at), statusName: name });
    }
    if (closedAt.size === 0) return [];

    const ids = Array.from(closedAt.keys());
    const { data: orders } = await supabase
        .from('orders')
        .select('id, number, status, total_summ, manager_id, "customer"')
        .in('id', ids);

    // Разговор ПОСЛЕ закрытия тоже снимает вопрос: менеджер мог перезвонить и
    // выяснить причину уже потом — это и есть нужный нам результат.
    //
    // Звонки — через общую связь: привязка из RetailCRM, наш матчинг запасной.
    const callsByOrder = new Map<number, string[]>();
    const callAt = new Map<string, string>();
    {
        const { data: links } = await supabase
            .from('call_order_link')
            .select('order_id, telphin_call_id, started_at')
            .in('order_id', ids);
        for (const l of ((links ?? []) as any[])) {
            const list = callsByOrder.get(Number(l.order_id)) ?? [];
            list.push(String(l.telphin_call_id));
            callsByOrder.set(Number(l.order_id), list);
            callAt.set(String(l.telphin_call_id), String(l.started_at));
        }
    }

    const perManager = new Map<number | null, number>();
    const tasks: Task[] = [];

    for (const o of ((orders ?? []) as any[])) {
        const id = Number(o.id);
        const closed = closedAt.get(id);
        if (!closed) continue;
        // Заказ вернули в работу руками — он уже не в отмене, и напоминать не о чем.
        if (!cancelNames.has(String(o.status))) continue;

        const managerId = o.manager_id === null || o.manager_id === undefined ? null : Number(o.manager_id);
        if (managerId === null) continue;
        if (settings.planManagerIds.length > 0 && !settings.planManagerIds.includes(managerId)) continue;

        // Разговор за три дня до закрытия или в любой момент после него.
        const closedMs = new Date(closed.at).getTime();
        const spoke = (callsByOrder.get(id) ?? []).some((cid) => {
            const at = callAt.get(cid);
            if (!at) return false;
            const ms = new Date(at).getTime();
            return ms >= closedMs - 3 * 86_400_000;
        });
        if (spoke) continue;

        const taken = perManager.get(managerId) ?? 0;
        if (taken >= settings.cancelReturnPerDay) continue;
        perManager.set(managerId, taken + 1);

        const days = Math.max(0, Math.floor((Date.now() - closedMs) / 86_400_000));
        tasks.push({
            orderId: id,
            number: String(o.number ?? ''),
            client: String(o.customer?.nickName || o.customer?.name || ''),
            statusCode: String(o.status),
            statusName: closed.statusName,
            amount: Number(o.total_summ ?? 0),
            managerId,
            reasonCode: 'cancel_unconfirmed',
            reasonText:
                `закрыт ${days === 0 ? 'сегодня' : `${days} дн назад`} без разговора с клиентом — ` +
                `выяснить причину и закрыть с понятной. Если звонок был не с рабочего номера, скажи мне`,
            weight: Number(o.total_summ ?? 0),
        });
    }

    return tasks;
}

async function loadClientTouchTasks(settings: Settings, today: string): Promise<Task[]> {
    const perDay = settings.clientTouchPerDay;
    if (perDay <= 0) return [];

    const { data, error } = await supabase.rpc('sales_client_touch_candidates', { p_today: today });
    if (error) return [];

    // Половина мест — тем, кому считали, но кто не купил. Без квоты они не
    // попадут в план никогда: по деньгам постоянный клиент всегда выше.
    // Кого из них брать, решает выборка базы (правила владельца 11.12.2026,
    // миграция 20261211): только крупные — выручка по ФНС от порога, а без
    // ИНН — просчёт от порога. Тех, кто лишь обращался, в блоке нет.
    const quotaNew = Math.max(1, Math.floor(perDay / 2));
    const byManager = new Map<number | null, Task[]>();
    // Последний заказ клиента — только чтобы найти его карточку: в строке
    // плана чужой заказ не называем, а карточка клиента общая.
    const cardOrder: Array<[Task, number]> = [];
    const newByManager = new Map<number, number>();

    /**
     * Чей последний заказ у клиента.
     *
     * Касание по клиенту уходит тому, за кем закреплена карточка, а последний
     * заказ этого клиента может вести другой менеджер: тогда в плане стоял
     * чужой номер («выходит мне заказ Ирины» — Лена Парфёнова 16.10.2026).
     * Задачу оставляем владельцу клиента, а чужой заказ в строке не называем:
     * звонить по клиенту — его работа, лезть в чужой заказ — нет.
     */
    const lastOrderIds = ((data ?? []) as any[])
        .map((r) => Number(r.last_order_id ?? 0))
        .filter((id) => Number.isFinite(id) && id > 0);
    const orderManager = new Map<number, number | null>();
    if (lastOrderIds.length) {
        const { data: ownerRows } = await supabase
            .from('orders')
            .select('id, manager_id')
            .in('id', Array.from(new Set(lastOrderIds)));
        for (const row of ((ownerRows ?? []) as any[])) {
            orderManager.set(Number(row.id), row.manager_id === null ? null : Number(row.manager_id));
        }
    }

    for (const r of (data ?? []) as any[]) {
        const managerId = r.manager_id === null ? null : Number(r.manager_id);
        // Бесхозных клиентов не раздаём наугад: звонок «здравствуйте, я от
        // компании, с которой вы не говорили» хуже, чем не позвонить.
        if (managerId === null) continue;
        if (settings.planManagerIds.length > 0 && !settings.planManagerIds.includes(managerId)) continue;

        const list = byManager.get(managerId) ?? [];
        if (list.length >= perDay) continue;

        const isNew = String(r.stage) !== 'kupil';
        const takenNew = newByManager.get(managerId) ?? 0;
        // Покупавшего не берём на место, зарезервированное под непокупавшего.
        if (!isNew && list.length >= perDay - quotaNew + takenNew) continue;

        const days = Number(r.days_since ?? 0);
        const bought = Number(r.total_summ ?? 0);
        const stage = String(r.stage);
        const potential = Number(r.last_order_amount ?? 0);
        // Кто это вообще: «производство мебели, 8 филиалов» превращает холодный
        // звонок в разговор по делу. Данные из Dadata, могут ещё не приехать.
        const about = [
            r.activity ? String(r.activity).replace(/\s*\(ОКВЭД[^)]*\)/, '') : '',
            Number(r.branches ?? 0) > 1 ? `филиалов ${Number(r.branches)}` : '',
        ]
            .filter(Boolean)
            .join(', ');
        const tail = about ? ` (${about})` : '';
        const reasonText =
            stage === 'kupil'
                ? `Покупал на ${Math.round(bought).toLocaleString('ru-RU')} ₽, молчим ${days} дн. Позвонить, узнать планы`
                : stage === 'schitali'
                  ? potential > 0
                      ? `Считали на ${Math.round(potential).toLocaleString('ru-RU')} ₽, не купил, ${days} дн назад. ` +
                        'Позвонить, узнать, чем закончилось'
                      : // Ноль здесь означает заявку без просчёта, а не сделку на
                        // ноль рублей. Писать «считали на 0 ₽» — врать человеку.
                        `Обращался ${days} дн назад, до сделки не дошло. Позвонить, узнать, что нужно`
                  : `Обращался ${days} дн назад, до просчёта не дошло. Позвонить, узнать, что нужно`;
        // Хвост с описанием компании клеим ко всем поводам одинаково.

        // Заказ называем, только если он ведётся этим же менеджером.
        const lastOrderId = Number(r.last_order_id ?? 0);
        const ourOrder = lastOrderId > 0 && orderManager.get(lastOrderId) === managerId;

        const task: Task = {
            orderId: ourOrder ? lastOrderId : 0,
            number: ourOrder ? String(r.last_order_number ?? '') : '',
            client: r.client_name ?? '',
            statusCode: 'client_touch',
            statusName: 'Отношения с клиентом',
            // В строке показываем то, что даёт вес: у покупавшего — покупки, у
            // остальных — сумма просчёта.
            amount: stage === 'kupil' ? bought : potential,
            managerId,
            reasonCode: 'client_touch',
            reasonText: reasonText + tail,
            weight: Math.max(bought, potential),
        };
        list.push(task);
        cardOrder.push([task, lastOrderId]);
        byManager.set(managerId, list);
        if (isNew) newByManager.set(managerId, takenNew + 1);
    }

    await attachClientCards(cardOrder);
    return Array.from(byManager.values()).flat();
}

/**
 * Карточка клиента для задач развития — по его последнему заказу.
 *
 * Тот же путь, что у кнопки «карточка заказчика» в заказе: заказчик-юрлицо
 * открывается сам, живой человек — через компанию, где он контактное лицо.
 * Карточки нет — ссылки нет, строка остаётся текстом. Три запроса на весь
 * план, раз в день.
 */
async function attachClientCards(pairs: Array<[Task, number]>): Promise<void> {
    const orderIds = Array.from(new Set(pairs.map(([, id]) => id).filter((id) => Number.isFinite(id) && id > 0)));
    if (orderIds.length === 0) return;

    const { data: orderRows } = await supabase
        .from('orders')
        .select('id, customer, rp_customer_id:raw_payload->customer->>id')
        .in('id', orderIds);
    const customerOfOrder = new Map<number, string>();
    for (const row of (orderRows ?? []) as any[]) {
        const customerId = row.customer?.id ?? row.rp_customer_id ?? null;
        if (customerId) customerOfOrder.set(Number(row.id), String(customerId));
    }
    const customerIds = Array.from(new Set(customerOfOrder.values()));
    if (customerIds.length === 0) return;

    const cardOf = new Map<string, number>();
    const { data: cards } = await supabase.from('clients').select('id').in('id', customerIds);
    for (const row of (cards ?? []) as any[]) cardOf.set(String(row.id), Number(row.id));

    // Заказчик — человек, а не компания: берём компанию, где он контактное
    // лицо, с наибольшим числом заказов (как companyOfContact).
    const people = customerIds.filter((id) => !cardOf.has(id));
    if (people.length > 0) {
        const { data: links } = await supabase
            .from('client_contacts')
            .select('client_id, contact_id, orders_count')
            .in('contact_id', people);
        const best = new Map<string, { clientId: number; orders: number }>();
        for (const row of (links ?? []) as any[]) {
            if (!row.client_id) continue;
            const key = String(row.contact_id);
            const orders = Number(row.orders_count ?? 0);
            const prev = best.get(key);
            if (!prev || orders > prev.orders) best.set(key, { clientId: Number(row.client_id), orders });
        }
        for (const [key, v] of Array.from(best.entries())) cardOf.set(key, v.clientId);
    }

    for (const [task, orderId] of pairs) {
        const customerId = customerOfOrder.get(orderId);
        task.clientCardId = customerId ? cardOf.get(customerId) ?? null : null;
    }
}

/**
 * Сообщить владельцу, что прогон упал.
 *
 * Сегодня утренний план не ушёл из-за ошибки в коде, и узнали мы об этом от
 * человека, который ждал сообщений. Молчащий бот неотличим от бота, у которого
 * нет работы, — поэтому о своей поломке он обязан сказать сам.
 */
export async function notifyOwnerFailure(where: string, error: string, tail?: string): Promise<void> {
    try {
        await sendTyped(
            'sales.bot_failure',
            `⚠️ Бот-РОП: ${where} не отработал.\n\nОшибка: ${String(error).slice(0, 300)}\n\n` +
                (tail ?? 'Планы и отчёты сегодня не ушли. Запустить вручную можно повторным вызовом крона.'),
        );
    } catch {
        // Если и это не отправилось — молчим: падать на уведомлении о падении
        // было бы совсем нелепо.
    }
}

export type MorningResult = {
    date: string;
    managers: number;
    tasks: number;
    crmSet: number;
    notesWritten: number;
    notesSkipped: number;
    sent: boolean;
    /** Кому сообщение не доставлено. Пусто — рассылка прошла целиком. */
    failures: string[];
    /**
     * Что решил ИИ-РОП по каждому менеджеру и что срезали сторожа. Пусто —
     * решал код: выключен, не ответил или нет ключа модели.
     */
    chief: string[];
    /**
     * Заказы, попавшие в план. Нужны ночной оценке: прежде чем утром давать по
     * заказу совет, его баллы ОКК должны быть свежими. Сверка считает план
     * вхолостую (dryRun) и ставит эти заказы на переоценку первыми.
     */
    orderIds: number[];
};

/**
 * Ставит дату следующего контакта в карточке заказа.
 *
 * Пишем через общую дверь правки заказа — в нашу базу: с 09.10.2026 заказы
 * ведутся только в ОКК.
 *
 * Ошибка одного заказа не должна отменять рассылку: план в чате полезен и без
 * записи даты, а провал виден в crm_error.
 */
async function setContactDate(
    orderId: number,
    _site: string,
    date: string,
    currentDate?: string | null,
): Promise<{ ok: boolean; error?: string }> {
    // Второй рубеж поверх правил отбора: дату, назначенную на будущее, не
    // перезаписываем никогда. Даже если заказ попал в план по ошибке, стереть
    // договорённость с клиентом нельзя.
    if (currentDate && currentDate.slice(0, 10) > date) {
        return { ok: false, error: 'дата контакта назначена на будущее — не трогаем' };
    }

    try {
        // Отметка «правил робот»: без неё сверка дня видит в этой записи
        // перенос даты менеджером и пишет человеку нарушение за работу бота.
        const res = await editOrder(orderId, {
            customFields: { data_kontakta: date },
            actorBot: 'sales-rop',
        });
        return res.ok ? { ok: true } : { ok: false, error: res.reason };
    } catch (e: any) {
        return { ok: false, error: e.message };
    }
}


/**
 * Собрать всю работу, какую сегодня можно дать одному отделу: живые сделки,
 * письма без ответа, закрытые без разговора, отношения, развитие и обзвон
 * базы.
 *
 * Пороги приходят параметром, потому что сбор нужен дважды и разными мерками:
 * людям — по норме дня, ИИ-РОПу — пул втрое шире, чтобы ему было из чего
 * выбирать. Решение РОПа всё равно срежется до настоящей нормы сторожами в
 * chief.ts, а план по правилам остаётся на случай, если он не ответит.
 */
/**
 * Чем руководствуется РОП, кроме пула работы.
 *
 * Задача у него две: выполнить план и вести отдел к стратегической цели. Чтобы
 * решать день, ему нужны те же вещи, что живому руководителю: план и факт,
 * отпуска, мотивация менеджера, его результаты за прошлую неделю и регламенты
 * отдела. Всё это уже есть в системе, и читается оттуда, где заведено:
 * планы — из «Настройки мотивации → Планы», отпуска — из «Катерины», итоги —
 * из суточной статистики, регламенты — из базы знаний, той же, по которой
 * работают менеджеры.
 *
 * Собирается один раз на прогон: по менеджерам различается только выборка.
 */
export type ChiefShared = {
    departmentPlan: number;
    departmentFact: number;
    personalPlans: Map<number, number>;
    personalFacts: Map<number, number>;
    workdaysLeft: number;
    week: { from: string; to: string; rows: Awaited<ReturnType<typeof loadWeek>> };
    motivation: Map<number, { scheme: string; blocks: string[] }>;
    playbook: Array<{ title: string; content: string }>;
    strategicGoal: string;
};

export async function loadChiefShared(today: string, settings: Settings): Promise<ChiefShared> {
    const week = lastWeek(today);

    const [departmentPlan, personalPlans, personalFacts, weekRows, playbook, motivation] = await Promise.all([
        loadMonthPlan(today, settings.monthPlan),
        loadPersonalPlans(today),
        loadMonthSoldByManager(today).catch(() => new Map<number, number>()),
        loadWeek(week.from, week.to).catch(() => []),
        loadSalesPlaybook(),
        loadMotivation(today),
    ]);

    let departmentFact = 0;
    for (const value of Array.from(personalFacts.values())) departmentFact += value;

    return {
        departmentPlan,
        departmentFact,
        personalPlans,
        personalFacts,
        workdaysLeft: workdaysLeftInMonth(today),
        week: { from: week.from, to: week.to, rows: weekRows },
        motivation,
        playbook,
        strategicGoal: settings.strategicGoal,
    };
}

/**
 * Регламенты, нормативы и скрипты отдела продаж.
 *
 * Лежат в базе знаний Семёна (раздел `sales-department`) — там же, откуда
 * менеджер читает справку. Отдельного файла с правилами для РОПа быть не
 * должно: знания агентов живут в РАГ, а не в коде, иначе бот и человек начнут
 * работать по разным версиям одного регламента.
 */
async function loadSalesPlaybook(): Promise<Array<{ title: string; content: string }>> {
    const { data, error } = await supabase
        .from('okk_consultant_knowledge')
        .select('title, content')
        .eq('section_key', 'sales-department')
        .eq('type', 'instruction')
        .eq('is_active', true)
        .order('title');
    if (error) return [];
    return ((data ?? []) as any[])
        .map((r) => ({ title: String(r.title ?? ''), content: String(r.content ?? '') }))
        .filter((r) => r.title && r.content);
}

/** Чем менеджеру платят: схема мотивации и её включённые блоки, по-русски. */
async function loadMotivation(today: string): Promise<Map<number, { scheme: string; blocks: string[] }>> {
    const out = new Map<number, { scheme: string; blocks: string[] }>();
    const [{ data: comps }, { data: schemes }, { data: schemeBlocks }] = await Promise.all([
        supabase.from('salary_manager_comp').select('manager_id, scheme_code, effective_from').lte('effective_from', today),
        supabase.from('salary_scheme').select('id, code, name, effective_from, archived_at'),
        supabase.from('salary_scheme_block').select('scheme_id, block_code, enabled, sort_order').order('sort_order'),
    ]);

    // Название блока — из каталога конструктора: кодов вроде «conv_bonus»
    // человек не читает, а бриф читает человек, когда проверяет решение.
    const blockName = new Map(listBlocks().map((b) => [b.code, b.name]));

    const schemeByCode = new Map<string, { id: string; name: string }>();
    for (const row of ((schemes ?? []) as any[])
        .filter((r) => !r.archived_at && String(r.effective_from ?? '').slice(0, 10) <= today)
        .sort((a, b) => String(a.effective_from).localeCompare(String(b.effective_from)))) {
        schemeByCode.set(String(row.code), { id: String(row.id), name: String(row.name ?? row.code) });
    }

    const blocksByScheme = new Map<string, string[]>();
    for (const row of (schemeBlocks ?? []) as any[]) {
        if (row.enabled === false) continue;
        const list = blocksByScheme.get(String(row.scheme_id)) ?? [];
        const name = blockName.get(String(row.block_code)) ?? String(row.block_code);
        if (!list.includes(name)) list.push(name);
        blocksByScheme.set(String(row.scheme_id), list);
    }

    const latest = new Map<number, { code: string; from: string }>();
    for (const row of (comps ?? []) as any[]) {
        const id = Number(row.manager_id);
        const from = String(row.effective_from).slice(0, 10);
        const prev = latest.get(id);
        if (!prev || prev.from <= from) latest.set(id, { code: String(row.scheme_code), from });
    }

    for (const [managerId, comp] of Array.from(latest.entries())) {
        const scheme = schemeByCode.get(comp.code);
        if (!scheme) continue;
        out.set(managerId, { scheme: scheme.name, blocks: blocksByScheme.get(scheme.id) ?? [] });
    }
    return out;
}

/** Контекст одного менеджера: из общего снимка плюс его отпуска. */
export function chiefContextFor(params: {
    managerId: number;
    today: string;
    shared: ChiefShared;
    absences: Absence[];
    nameById: Map<number | null, { name: string; tg: string }>;
}): ChiefContext {
    const { managerId, today, shared, absences, nameById } = params;
    const ahead = nextAbsence(absences, managerId, today);
    const week = shared.week.rows.find((r) => r.managerId === managerId);

    return {
        plan: {
            personal: shared.personalPlans.get(managerId) ?? 0,
            personalFact: shared.personalFacts.get(managerId) ?? 0,
            department: shared.departmentPlan,
            departmentFact: shared.departmentFact,
            workdaysLeft: shared.workdaysLeft,
        },
        strategicGoal: shared.strategicGoal,
        motivation: shared.motivation.get(managerId) ?? null,
        results: week
            ? {
                  from: shared.week.from,
                  to: shared.week.to,
                  issued: week.tasksIssued,
                  touched: week.tasksTouched,
                  talks: week.tasksConfirmed,
                  replied: week.tasksReplied,
                  moved: week.tasksMoved,
                  money: week.tasksMoney,
                  callMinutes: week.callMinutes,
              }
            : null,
        ownAbsenceAhead: ahead
            ? { from: ahead.from, to: ahead.to, days: Math.max(0, Math.round((new Date(`${ahead.from}T00:00:00Z`).getTime() - new Date(`${today}T00:00:00Z`).getTime()) / 86_400_000)) }
            : null,
        teamAway: absentToday(absences, today)
            .filter((a) => a.managerId !== managerId)
            .map((a) => ({ name: nameById.get(a.managerId)?.name ?? `менеджер ${a.managerId}`, to: a.to })),
        playbook: shared.playbook,
    };
}

/**
 * Кому уходит план: список из настроек, иначе все активные менеджеры бота.
 *
 * Нужен, чтобы норма дня была у человека, даже когда живых заказов у него нет
 * вовсе: иначе день остаётся пустым, а работа вдолгую не даётся никогда.
 */
async function planRecipients(t: Settings, today: string, absences: Absence[]): Promise<number[]> {
    const all =
        t.planManagerIds.length > 0
            ? t.planManagerIds
            : ((
                  await supabase.from('sales_rop_manager').select('manager_id').eq('is_active', true)
              ).data ?? ([] as any[]))
                  .map((r: any) => Number(r.manager_id))
                  .filter((x: number) => Number.isFinite(x) && x > 0);

    // Человек в отпуске плана не получает, и работу вдолгую под него не
    // подбираем вовсе: за две недели отсутствия накопилось бы двести задач,
    // которые к возвращению уже неверны.
    return (all as number[]).filter((id: number) => !absenceOn(absences, id, today));
}

export async function collectTasks(params: {
    orders: Awaited<ReturnType<typeof loadPresaleOrders>>;
    today: string;
    t: Awaited<ReturnType<typeof loadSettings>>;
    intake: Map<number | null, number>;
    personalLoad: Map<number | null, number>;
    /** Отпуска: кому план сегодня не положен. */
    absences: Absence[];
}): Promise<Map<number | null, Task[]>> {
    const { orders, today, t, intake, personalLoad, absences } = params;
    const plan = buildPlan(orders, today, t, intake, personalLoad);

    // Развитие добавляется после основного плана: сначала то, что горит.
    const plannedIds = new Set<number>();
    for (const tasks of Array.from(plan.values())) {
        for (const task of tasks) plannedIds.add(task.orderId);
    }

    // Недобор до нормы дня считаем КАЖДОМУ, кому уходит план, а не только тем,
    // у кого нашлись живые заказы.
    //
    // Пока норма была только у них, менеджер с сухим портфелем не получал
    // развития вовсе: загрузчики отсекают его строкой `room === 0`. У Гордеевой
    // 11.11.2026 было 39 кандидатов на развитие и 271 на обзвон базы — и ни
    // одной задачи, только два напоминания об отношениях, те же каждый день.
    // Матвеевой развитие досталось в тот же день лишь потому, что по одному её
    // заказу поставили дату контакта: пул скакнул с 9 до 54.
    const shortfall = new Map<number | null, number>();
    const recipients = new Set<number | null>(plan.keys());
    for (const id of await planRecipients(t, today, absences)) recipients.add(id);
    for (const managerId of Array.from(recipients)) {
        const tasks = plan.get(managerId) ?? [];
        const personal = Math.min(2, Math.max(0.5, personalLoad.get(managerId) ?? 1));
        shortfall.set(
            managerId,
            Math.max(
                0,
                Math.round(t.dailyTarget * personal) - tasks.length - Math.round(intake.get(managerId) ?? 0),
            ),
        );
    }

    // Отношения с клиентом — отдельная работа от сделок. Сюда попадает и тот,
    // кто ни разу ничего не купил: обратился Росатом, посчитали, не сложилось —
    // забыть его нельзя, а по сделке напоминать нечего, она закрыта.
    // Закрытые без разговора — вперёд остального: это не напоминание, а
    // возврат в работу, и место под него резервируется до развития и обзвона.
    for (const back of await loadSilentCancelTasks(t, today)) {
        const list = plan.get(back.managerId) ?? [];
        list.push(back);
        plan.set(back.managerId, list);
        plannedIds.add(back.orderId);
    }

    // Письма без ответа — вперёд обзвона: клиент уже обратился сам.
    for (const mail of await loadUnansweredMailTasks(t, orders)) {
        if (plannedIds.has(mail.orderId)) continue;
        const list = plan.get(mail.managerId) ?? [];
        list.push(mail);
        plan.set(mail.managerId, list);
        plannedIds.add(mail.orderId);
    }

    for (const touch of await loadClientTouchTasks(t, today)) {
        const list = plan.get(touch.managerId) ?? [];
        list.push(touch);
        plan.set(touch.managerId, list);
    }

    // Один и тот же снимок на оба блока развития: лишний запрос к базе в
    // утреннем прогоне ничего не уточняет.
    const clientsWithOpenDeal = await loadClientsWithOpenDeal();

    for (const dev of await loadDevelopmentTasks(t, plannedIds, shortfall, clientsWithOpenDeal)) {
        const list = plan.get(dev.managerId) ?? [];
        list.push(dev);
        plan.set(dev.managerId, list);
        plannedIds.add(dev.orderId);
        shortfall.set(dev.managerId, Math.max(0, (shortfall.get(dev.managerId) ?? 0) - 1));
    }

    // Если и развития не хватило — добираем обзвоном базы. Клиентов, которые
    // когда-то покупали и давно молчат, хватает всегда; умного повода для
    // звонка тут нет, и притворяться, что он есть, не надо: «давно не покупали»
    // это честная причина позвонить.
    for (const task of await loadReactivationTasks(t, plannedIds, shortfall, clientsWithOpenDeal)) {
        const list = plan.get(task.managerId) ?? [];
        list.push(task);
        plan.set(task.managerId, list);
        plannedIds.add(task.orderId);
    }

    // Карточка клиента — до раскладки под менеджера развития: по ней у
    // остальных убирается развитие клиентов, которых ведёт он.
    const longTerm = (x: Task) => ['development', 'reactivation', 'client_touch'].includes(String(x.reasonCode)) && !x.clientCardId;
    await attachClientCards(Array.from(plan.values()).flat().filter(longTerm).map((x) => [x, x.orderId]));

    // Менеджер по развитию клиентов (решение владельца 13.12.2026): у него
    // клиенты развития всей компании по своей норме, а у остальных из плана
    // уходит работа вдолгую по клиентам, которых ведёт он.
    // Клиентов отбирает Анна, список на день готовит фон до 08:00 МСК
    // (cron/client-dev-prepare), здесь он только читается. Сбой здесь не роняет план остальных:
    // 14.12.2026 таймаут на этом шаге оставил без плана весь отдел.
    try {
        // Не прозвонил вчерашних — новых не даём, пока не прозвонит (владелец
        // 15.12.2026). Остаток переносит «Мой день»; доделает его днём — новые
        // клиенты выдадутся сразу (issueClientDevDay).
        const behind = new Set<number>();
        for (const id of Array.from(await getClientDevManagerIds())) {
            if ((await loadDevLeftovers(id, today)) > 0) behind.add(id);
        }
        await arrangeClientDevPlan(plan, {
            today,
            perDay: (id) => clientDevNormForDay({
                fullNorm: t.clientDevTasksPerDay,
                startDate: t.clientDevStarts.get(id),
                ramp: t.clientDevRamp,
                today,
            }),
            touchDays: t.clientDevTouchDays,
            skip: (id) => behind.has(id),
            absent: (id) => Boolean(absenceOn(absences, id, today)),
        });
    } catch (e: any) {
        logError('sales-rop/morning', e, { step: 'клиенты развития' });
        await notifyOwnerFailure(
            'План менеджера по развитию клиентов',
            String(e?.message ?? e),
            'У менеджера по развитию сегодня нет клиентов в «Моём дне». План остальных собран.',
        );
    }
    const devTasks = Array.from(plan.values()).flat().filter((x) => x.reasonCode === 'development' && !x.clientCardId);
    await attachClientCards(devTasks.map((x) => [x, x.orderId]));

    return plan;
}

/**
 * Письмо клиента без ответа (ТЗ переписки §9, этап 3).
 *
 * Разговор «ждём нас» — это невыполненная работа ровно так же, как
 * просроченный контакт: клиент написал, а ему не ответили. До сих пор план
 * видел звонки и даты, но не почту — и письмо могло лежать неделю, пока
 * менеджер уверен, что по заказу тихо.
 *
 * Берём заказы, где последнее входящее письмо свежее последнего нашего и
 * старше суток. Сутки — чтобы не дёргать по письму, пришедшему час назад.
 */
async function loadUnansweredMailTasks(settings: Settings, orders: PresaleOrder[]): Promise<Task[]> {
    /** Сколько ждать, прежде чем считать письмо оставшимся без ответа. */
    const MIN_HOURS = 24;
    /** Сколько таких заказов даём одному менеджеру за день. */
    const PER_MANAGER = 3;

    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();

    const byNumber = new Map<string, PresaleOrder>();
    for (const order of orders) byNumber.set(String(order.number), order);
    if (!byNumber.size) return [];

    // Страницами до конца: база отдаёт не больше тысячи строк за запрос, а
    // писем за месяц больше (lib/sales-rop/mail-unanswered.ts).
    const incoming = await readAllPages<any>((from, to) => supabase
        .from('incoming_emails')
        .select('created_crm_order_number, received_at, subject')
        .not('created_crm_order_number', 'is', null)
        .gt('received_at', since)
        .order('received_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to), 'письма клиентов');

    const letters = lastLetters(incoming.map((r) => ({ number: r.created_crm_order_number, receivedAt: r.received_at, subject: r.subject })))
        .filter((l) => {
            const order = byNumber.get(l.number);
            if (!order) return false;
            if (settings.excludedStatuses.includes(order.statusCode)) return false;
            return !(settings.planManagerIds.length > 0 && order.managerId !== null && !settings.planManagerIds.includes(order.managerId));
        });
    if (!letters.length) return [];

    /**
     * Ответы ищем по номерам этих заказов — из карточки заказа и из самого
     * ящика: менеджер мог ответить почтой, а не из ОКК. Требовать ответ на уже
     * отвеченное письмо — верный способ сделать план недостоверным.
     */
    const sent: Array<{ number: unknown; at: unknown }> = [];
    for (const numbers of chunks(letters.map((l) => l.number))) {
        const [card, box] = await Promise.all([
            readAllPages<any>((from, to) => supabase
                .from('order_email_sends')
                .select('order_number, created_at')
                .in('order_number', numbers)
                .gt('created_at', since)
                .order('created_at', { ascending: false })
                .order('id', { ascending: true })
                .range(from, to), 'наши письма из заказов'),
            readAllPages<any>((from, to) => supabase
                .from('outgoing_emails')
                .select('order_number, sent_at')
                .in('order_number', numbers)
                .gt('sent_at', since)
                .order('sent_at', { ascending: false })
                .order('id', { ascending: true })
                .range(from, to), 'наши письма из ящика'),
        ]);
        for (const r of card) sent.push({ number: r.order_number, at: r.created_at });
        for (const r of box) sent.push({ number: r.order_number, at: r.sent_at });
    }

    const candidates: Array<Task & { letterAt: number }> = [];

    for (const letter of withoutReply(letters, sent)) {
        const number = letter.number;
        const order = byNumber.get(number) as PresaleOrder;
        const letterAt = new Date(letter.receivedAt).getTime();

        const hours = Math.floor((Date.now() - letterAt) / 3_600_000);
        if (hours < MIN_HOURS) continue;

        const days = Math.floor(hours / 24);
        candidates.push({
            orderId: order.orderId,
            number,
            client: order.client,
            statusCode: order.statusCode,
            statusName: order.statusName,
            amount: order.amount,
            managerId: order.managerId,
            reasonCode: 'mail_unanswered',
            reasonText:
                `клиент написал ${days <= 1 ? 'вчера' : `${days} дн назад`} и ответа не получил` +
                `${letter.subject ? ` («${letter.subject.slice(0, 60)}»)` : ''} — ответь письмом в заказе`,
            weight: order.amount,
            letterAt,
        });
    }

    /**
     * Сначала те, кто ждёт дольше. Без ограничения в план падало бы три сотни
     * заказов разом (замер 11.10.2026: 354) — столько писем за день никто не
     * разберёт, и план перестал бы работать как план.
     */
    candidates.sort((a, b) => a.letterAt - b.letterAt);

    const perManager = new Map<number | null, number>();
    const tasks: Task[] = [];

    for (const candidate of candidates) {
        const taken = perManager.get(candidate.managerId) ?? 0;
        if (taken >= PER_MANAGER) continue;
        perManager.set(candidate.managerId, taken + 1);

        const { letterAt: _letterAt, ...task } = candidate;
        tasks.push(task);
    }

    return tasks;
}

export async function runMorning(today: string, opts: { dryRun?: boolean } = {}): Promise<MorningResult & { preview: string[] }> {
    // В выходные и праздники план не собирается и не рассылается (владелец
    // 13.12.2026). Крон идёт каждый день: рабочая суббота тоже получает план.
    if (!isWorkingDay(today, await loadWorkCalendar())) {
        return {
            date: today, managers: 0, tasks: 0, crmSet: 0, notesWritten: 0, notesSkipped: 0,
            sent: false, failures: [], chief: [], orderIds: [], preview: ['Нерабочий день — план не формируется.'],
        };
    }
    const settings = await loadSettings();

    // Профили клиентов пересчитываются раз в сутки, здесь: разбор позиций всех
    // заказов за три года занимает минуты, и делать это на каждый запрос нельзя.
    if (!opts.dryRun) {
        // Запрос Supabase — thenable, а не Promise: .catch() у него появляется
        // только после await, и цепочка «rpc(...).catch(...)» падает на ровном
        // месте. Ошибка вылезла в первый же боевой прогон.
        try {
            await supabase.rpc('sales_refresh_client_profiles');
        } catch {
            // Профили суточной давности лучше, чем сорванная рассылка.
        }
        try {
            // Снимок отношений с клиентами: 13 секунд на всю базу (18 161
            // строка). Было две, пока покупки брались готовым счётчиком из
            // RetailCRM; теперь они считаются по нашим заказам.
            await supabase.rpc('sales_refresh_client_relations');
        } catch {
            // То же правило: вчерашний снимок лучше, чем несобранный план.
        }
    }

    const all = await loadPresaleOrders();
    const orders = all.filter((o) => !settings.excludedStatuses.includes(o.statusCode));
    // Поток новых заявок по факту: их разбирают в тот же день, и место под них
    // резервируется раньше нашего плана.
    const { data: intakeRows } = await supabase.rpc('sales_rop_daily_intake', { p_days: 30 });
    const intake = new Map<number | null, number>(
        ((intakeRows ?? []) as any[]).map((r) => [r.manager_id === null ? null : Number(r.manager_id), Number(r.per_day)]),
    );

    // Личная нагрузка поверх общей: добавить одной, не трогая другую.
    const personalLoad = await loadManagerFactors().catch(() => new Map<number | null, number>());
    // Два решения на один день, и собираются они одним кодом.
    //
    // План по правилам — то, что уходит людям, если ИИ-РОП молчит или работает
    // в теневом режиме. Пул для РОПа шире нормы: он должен выбирать, а не
    // соглашаться с тем, что код уже отрезал.
    // Отпуска читаем один раз: справочник один, его ведёт «Катерина».
    const absences = await loadAbsences();
    const plan = await collectTasks({ orders, today, t: settings, intake, personalLoad, absences });
    const poolFactor = settings.chiefEnabled ? Math.max(1, Math.round(settings.chiefPoolFactor)) : 1;
    const pool = settings.chiefEnabled
        ? await collectTasks({
              absences,
              orders,
              today,
              t: {
                  ...settings,
                  dailyTarget: settings.dailyTarget * poolFactor,
                  tasksPerManager: settings.tasksPerManager * poolFactor,
                  coldPerDay: settings.coldPerDay * poolFactor,
                  devPerDay: settings.devPerDay * poolFactor,
                  clientTouchPerDay: settings.clientTouchPerDay * poolFactor,
                  cancelReturnPerDay: settings.cancelReturnPerDay * poolFactor,
              },
              intake,
              personalLoad,
          })
        : null;

    const nameById = new Map<number | null, { name: string; tg: string }>();
    for (const o of orders) {
        // Уволенный менеджер или менеджер без ника: заказы у него настоящие, а
        // адресата нет. Такой блок уходит владельцу, иначе его не делает никто.
        const orphan = !o.managerActive || !o.telegram;
        nameById.set(o.managerId, {
            name: orphan ? `${o.managerName} (менеджер неактивен)` : o.managerName,
            tg: orphan ? settings.orphanTelegram : o.telegram,
        });
    }

    // --- РОП решает день ---
    //
    // К этому моменту код собрал факты: пул кандидатов, нормы, память о прошлых
    // попытках. Дальше решает руководитель — что взять, в каком порядке, с какой
    // целью и кого отложить. Код остаётся сторожем: работу не из пула не
    // принимает, норму дня превысить не даёт, живую сделку отложить не
    // позволяет, дату назад не сдвигает и хранит, почему каждая строка здесь.
    //
    // Не ответил, нет ключа, нет промпта — день остаётся тем, что собрали
    // правила: план важнее того, кто его составил.
    const chiefAdvice = new Map<string, TaskAdviceLine>();
    const chiefNotes = new Map<number | null, string>();
    const chiefPostpone: ChiefResult['postpone'] = [];
    const chiefLog: string[] = [];
    if (pool) {
        // План, мотивация, итоги недели, отпуска и регламенты — один снимок на
        // прогон: по менеджерам в нём меняется только выборка.
        const shared = await loadChiefShared(today, settings).catch(() => null);
        for (const [managerId, candidates] of Array.from(pool.entries())) {
            if (candidates.length === 0) continue;
            // Заказы без менеджера уходят владельцу отдельным блоком: решать за
            // него день некому и не за кого.
            if (managerId === null) continue;
            // Платим за решение только по тем, кому план вообще уходит.
            if (settings.planManagerIds.length > 0 && !settings.planManagerIds.includes(managerId)) continue;

            const own = ownTasks(candidates);
            const cap = dayCapacity({
                managerId,
                t: settings,
                ownCount: own.length,
                intakeByManager: intake,
                loadByManager: personalLoad,
            });
            const limits = {
                live: cap.room,
                // Работа вдолгую идёт сверх дневного лимита малой дозой, а у
                // менеджера с сухим портфелем добирает день до нормы — тем же
                // правилом, по которому её даёт код.
                longPlay: longPlayRoom({
                    cap,
                    ownCount: own.length,
                    base: settings.devPerDay + settings.clientTouchPerDay,
                }),
                minAlways: settings.minAlways,
                maxPostponeDays: settings.chiefMaxPostponeDays,
            };
            const who = nameById.get(managerId)?.name ?? `менеджер ${managerId ?? '—'}`;
            const memory = await loadTaskMemory(
                candidates.map((t) => t.orderId),
                { today, days: settings.chiefMemoryDays },
            ).catch(() => new Map());
            const anna = await loadAnnaSummaries(candidates.map((t) => t.orderId)).catch(() => new Map());

            const decided = await decideDay({
                managerName: who,
                today,
                pool: candidates,
                memory,
                anna,
                capacity: cap,
                limits,
                context: shared
                    ? chiefContextFor({ managerId, today, shared, absences, nameById })
                    : undefined,
            });
            if (!decided) {
                chiefLog.push(`${who}: РОП не ответил, день по правилам`);
                continue;
            }

            const result = applyChiefDecision({ pool: candidates, decision: decided.decision, limits });
            if (!opts.dryRun) {
                await logChiefDecision({
                    today,
                    managerId,
                    poolSize: candidates.length,
                    model: decided.model,
                    decision: decided.decision,
                    result,
                    applied: !settings.chiefShadow,
                });
            }
            chiefLog.push(
                `${who}: из ${candidates.length} взял ${result.tasks.length}`
                    + (result.postpone.length > 0 ? `, отложил ${result.postpone.length}` : '')
                    + (result.violations.length > 0 ? ` (сторожа: ${result.violations.join('; ')})` : '')
                    + (settings.chiefShadow ? ' — теневой режим, людям ушёл план по правилам' : ''),
            );

            // Теневой режим: решение записано в журнал, а день людям уходит по
            // правилам. Так два решения сравниваются на живых данных, ничем не
            // рискуя.
            if (settings.chiefShadow) continue;

            plan.set(managerId, result.tasks);
            for (const t of result.tasks) {
                const a = result.assignments.get(taskKey(t));
                if (!a) continue;
                chiefAdvice.set(`${t.orderId}:${t.reasonCode}`, {
                    action: a.action,
                    // «Почему» в задании РОПа заменено целью и вопросом: факт о
                    // заказе и так стоит строкой выше.
                    why: '',
                    offer: '',
                    goal: a.goal,
                    ask: a.ask,
                });
            }
            if (result.note) chiefNotes.set(managerId, result.note);
            chiefPostpone.push(...result.postpone);
        }

        // Ритм общения двигаем одним проходом после всех решений — тем же путём,
        // которым его двигает услышанный в разговоре отказ.
        if (chiefPostpone.length > 0 && !opts.dryRun && !settings.chiefShadow) {
            await applyChiefPostpones(chiefPostpone, today).catch(() => []);
        }
    }

    const preview: string[] = [];
    // Тексты утренних сообщений — чтобы показать их в CRM такими же, как в чате.
    const morningTexts: Array<{ plan_date: string; manager_id: number; text: string }> = [];
    const rows: any[] = [];
    const planned: Task[] = [];

    // Группируем по адресату, а не по менеджеру: заказы пятерых уволенных
    // достаются одному человеку, и пять отдельных сообщений подряд с его тегом —
    // это способ добиться, чтобы их не читали.
    const byRecipient = new Map<string, { name: string; tg: string; tasks: Task[]; managerId: number | null }>();
    // Менеджер развития получает план всегда: его в списке «кому план» нет,
    // а задачи ему ставит отдельный шаг (client-dev-plan.ts).
    const devManagers = await getClientDevManagerIds();
    const isDevTask = (t: Task) => t.managerId !== null && devManagers.has(Number(t.managerId));
    for (const [managerId, tasks] of Array.from(plan.entries())) {
        if (tasks.length === 0) continue;
        const dev = managerId !== null && devManagers.has(Number(managerId));
        if (!dev && settings.planManagerIds.length > 0 && (managerId === null || !settings.planManagerIds.includes(managerId))) {
            continue;
        }
        // В отпуске плана нет. Это не решение РОПа, а факт: человека нет на
        // работе, и список задач ему ни сделать, ни прочитать.
        const away = absenceOn(absences, managerId, today);
        if (away) {
            preview.push(`${nameById.get(managerId)?.name ?? managerId}: в отпуске до ${away.to.split('-').reverse().join('.')}, плана нет`);
            continue;
        }
        const who = nameById.get(managerId) ?? { name: 'без менеджера', tg: '' };
        const key = who.tg || who.name;
        const bucket = byRecipient.get(key) ?? { name: who.name, tg: who.tg, tasks: [], managerId };
        bucket.tasks.push(...tasks);
        byRecipient.set(key, bucket);
    }

    // Совет по каждой задаче: что сделать, почему и что предложить.
    //
    // Считается здесь, а не в правилах, потому что это вторая природа работы:
    // код уже решил, ЧТО брать в план, модель отвечает только О ЧЁМ говорить.
    // Совет кэшируется по состоянию заказа, поэтому назавтра по тем же заказам
    // модель не зовётся заново.
    //
    // Идём по одной задаче за раз, а не всеми сразу: рассылка не горит, а
    // полсотни одновременных запросов к модели упираются в её лимиты и роняют
    // весь утренний прогон ради подсказки к нему.
    const advices = new Map<string, TaskAdviceLine>(chiefAdvice);
    if (settings.taskAdviceEnabled) {
        for (const bucket of Array.from(byRecipient.values())) {
            for (const t of bucket.tasks) {
                const key = `${t.orderId}:${t.reasonCode}`;
                if (advices.has(key)) continue;
                // Менеджеру развития совет модели не считаем: у него 100 новых
                // клиентов в день, по одному вызову на каждого — это минуты и
                // риск уронить весь утренний прогон по лимиту времени. Что
                // брал, что предложить и о чём спросить — уже в тексте задачи.
                if (isDevTask(t)) continue;
                const clientKey = await clientKeyForOrder(t.orderId).catch(() => null);
                advices.set(key, await adviseTask(t, { clientKey }).catch(() => null));
            }
        }
    }

    for (const bucket of Array.from(byRecipient.values())) {
        // Живое обращение каждому своё. Не получилось — остаётся шаблон из
        // настроек: без приветствия сообщение начинаться не должно.
        const written = settings.greetingAi
            ? await generateGreeting({
                  firstName: firstNameOf(bucket.name),
                  date: new Date(today),
                  tasks: bucket.tasks.length,
                  amount: bucket.tasks.reduce((sum, t) => sum + t.amount, 0),
              }).catch(() => null)
            : null;

        const morningText = signed(
            formatMorning(
                { managerId: bucket.managerId, managerName: bucket.name, telegramUsername: bucket.tg, tasks: bucket.tasks },
                CRM_BASE,
                {
                    // Записка РОПа про день идёт сразу за приветствием: это его
                    // слова о том, на чём сегодня держать внимание.
                    greeting: [written?.greeting || settings.morningGreeting, chiefNotes.get(bucket.managerId)]
                        .filter(Boolean)
                        .join('\n\n'),
                    farewell: written?.farewell || settings.morningFarewell,
                    date: new Date(today),
                    advices,
                },
            ),
        );
        preview.push(morningText);

        // Тот же текст показываем в CRM при первом входе за день. Сохраняем
        // именно отправленный: пересобранный через час будет другим, и человек
        // решит, что одна из систем врёт.
        if (!opts.dryRun && bucket.managerId) {
            morningTexts.push({ plan_date: today, manager_id: bucket.managerId, text: morningText });
        }
        for (const t of bucket.tasks) {
            rows.push(taskRow(today, t));
            planned.push(t);
        }
    }

    if (!opts.dryRun && rows.length > 0) {
        // Сохраняем ДО отправки: вечером сверяется то, что просили утром, а не
        // то, что подошло бы под правило вечером.
        // Одна и та же работа могла попасть в план дважды (например, клиент
        // пришёл и по сделке, и по отношениям) — пишем по одной строке на ключ,
        // иначе Postgres отклоняет ВЕСЬ план целиком.
        const unique = new Map<string, any>();
        for (const row of rows) unique.set(String(row.task_key), row);

        const { error } = await supabase
            .from('sales_rop_task')
            .upsert(Array.from(unique.values()), { onConflict: 'plan_date,task_key' });
        if (error) throw new Error(error.message);
    }

    if (morningTexts.length > 0) {
        // Не критично: не сохранился текст — в CRM покажем список задач.
        const { error } = await supabase
            .from('sales_rop_morning_message')
            .upsert(morningTexts, { onConflict: 'plan_date,manager_id' });
        if (error) console.warn('[sales-rop] Текст утреннего плана не сохранился:', error.message);
    }

    // Дата следующего контакта в карточке заказа. План должен всплыть у
    // менеджера на его рабочем экране в RetailCRM, а не только в чате: в чат
    // заглядывают, а в CRM работают.
    let crmSet = 0;
    let notesWritten = 0;
    // Сколько раз промолчали: предыдущий совет висит нетронутым.
    let notesSkipped = 0;
    if (!opts.dryRun && settings.setCrmDate) {
        const siteById = new Map(orders.map((o) => [o.orderId, o.site]));
        const contactByOrder = new Map(orders.map((o) => [o.orderId, o.contactDate]));
        for (const t of planned) {
            // Тем, у кого контакт и так назначен на сегодня, писать нечего.
            if (t.reasonCode === 'contact_today') continue;
            // Касание клиента — работа без заказа: писать дату и комментарий некуда.
            if (Number(t.orderId) <= 0) continue;
            // Менеджер развития звонит клиентам других менеджеров по их старым
            // заказам. Дата контакта «сегодня» в таком заказе вытащила бы
            // клиента в «Мой день» его менеджера — клиенту звонили бы двое.
            if (isDevTask(t)) continue;
            const res = await setContactDate(
                t.orderId,
                siteById.get(t.orderId) || '',
                today,
                contactByOrder.get(t.orderId),
            );
            if (res.ok) crmSet += 1;

            // И сама рекомендация — в комментарий карточки. Менеджер работает в
            // заказе, а не в переписке: то, что надо сделать, должно лежать там,
            // куда он смотрит, когда открывает клиента.
            if (settings.writeCrmNotes) {
                const note = await appendRopNote(t.orderId, t.reasonText, new Date(today));
                if (note.ok) {
                    notesWritten += 1;
                    // Отмечаем момент записи: по нему в следующий раз решается,
                    // была ли работа после нашего совета.
                    await supabase
                        .from('sales_rop_task')
                        .update({ note_written_at: new Date().toISOString() })
                        .eq('plan_date', today)
                        .eq('task_key', taskKey(t));
                } else if (note.skipped === 'not-worked') {
                    notesSkipped += 1;
                }
            }
            await supabase
                .from('sales_rop_task')
                .update({ crm_date_set: res.ok, crm_error: res.error ?? null })
                .eq('plan_date', today)
                .eq('task_key', taskKey(t));
        }
    }

    // Одно сообщение на человека — приветствие и пожелание уже внутри него.
    const messages = preview;
    const direct = settings.deliverPlansToDm ? await loadDirectChats() : new Map<number, string>();

    let sent = false;
    // Кому план не ушёл. Пустой список — рассылка прошла целиком.
    const failures: string[] = [];
    if (!opts.dryRun && settings.enabled) {
        const buckets = Array.from(byRecipient.values());
        for (let i = 0; i < buckets.length; i += 1) {
            const bucket = buckets[i];
            const text = messages[i];
            const dm = bucket.managerId !== null ? direct.get(bucket.managerId) : undefined;
            // Нет личного чата — план всё равно уходит в общий: человек не должен
            // остаться без работы из-за того, что не написал боту.
            /**
             * Разбор идёт перед планом: пока менеджер не подтвердил прочтение,
             * личный план не отправляем. Добивка (крон раз в десять минут)
             * дошлёт его, как только разбор подтверждён. Нечего читать или
             * действует отсрочка — план уходит сразу, как раньше.
             */
            // Менеджер развития без тренировки «Разговор»: клиентов ему не выдаём
            // и письмом тоже. Пройдёт — план откроется на экране сразу.
            if (bucket.managerId !== null && await isPlanGated(Number(bucket.managerId)).catch(() => false)) continue;
            const planAllowed = await planAllowedForManager(bucket.managerId ?? null);
            if (text && !planAllowed && bucket.managerId !== null) {
                // Придерживаем план, а не выбрасываем: иначе человек останется
                // без работы на весь день из-за непрочитанного разбора.
                await supabase.from('sales_rop_pending_plan').upsert({
                    manager_id: bucket.managerId,
                    plan_date: today,
                    recipient_name: bucket.name,
                    text,
                    manager_chat_id: dm ?? null,
                    sent_at: null,
                }, { onConflict: 'manager_id,plan_date' });
            }
            if (text && planAllowed) {
                await sendTypedSafe('sales.plan_daily_dm', text, bucket.name, failures, {
                    // Менеджер назван — план ляжет в его чат с Семёном в CRM;
                    // Telegram останется запасным путём.
                    managerId: bucket.managerId ?? null,
                    managerChatId: dm ?? null,
                    // План менеджера развития — сотня клиентов: в общий чат
                    // его не дублируем, он есть в «Моём дне» и в чате с Семёном.
                    fallbackToGroup: !(bucket.managerId !== null && devManagers.has(Number(bucket.managerId))),
                });
            }
        }

        // Копия владельцу — те же сообщения слово в слово, с пометкой, чьё.
        //
        // Не сводка: по сводке «Ирина — 8 шт. на 2,1 млн» не видно, что в плане
        // восемь безнадёжных заказов и ни одного счёта. Реагировать на это надо
        // утром, пока день не прошёл, а вечерний отчёт показывает уже итог.
        //
        // Идёт отдельными сообщениями, а не одним: телеграм режет длинные, и
        // склеенные планы пятерых обрезались бы на втором.
        if (settings.ownerCopyMorning && settings.ownerChatId) {
            for (let i = 0; i < buckets.length; i += 1) {
                const text = messages[i];
                if (!text) continue;
                await sendTypedSafe(
                    'sales.plan_copy_owner',
                    `📨 Копия плана: ${buckets[i].name}\n\n${text}`,
                    'копия плана владельцу',
                    failures,
                );
            }
        }

        // В общий чат — короткая сводка: кто сколько получил. Подробности там
        // превращают рабочий чат в ленту, куда проваливаются оплаты.
        if (settings.summaryToGroup && settings.chatId && byRecipient.size > 0) {
            const lines = ['📋 Планы на сегодня разосланы:'];
            for (const b of Array.from(byRecipient.values())) {
                const live = b.tasks.filter((t) => t.reasonCode !== 'cold');
                const sum = live.reduce((s, t) => s + t.amount, 0);
                const who = b.tg ? `@${b.tg.replace(/^@/, '')}` : b.name;
                const where = b.managerId !== null && direct.has(b.managerId) ? '' : ' (плана в личке нет — смотри выше)';
                lines.push(`${who} — ${live.length} шт. на ${Math.round(sum).toLocaleString('ru-RU')} ₽${where}`);
            }
            await sendTypedSafe('sales.plan_daily_group', lines.join('\n'), 'сводка в общий чат', failures);
        }
        sent = true;

        // О сорванных отправках владелец узнаёт от бота, а не от менеджера,
        // который не дождался плана.
        if (failures.length > 0) {
            await notifyOwnerFailure(
                'Утренний план',
                failures.join('; '),
                'Остальные планы разосланы. Это частичный сбой, а не сорванный прогон.',
            );
        }
    }

    // Доли новых заявок (конверсия × закрытые за полгода) — раз в месяц, после
    // рассылки: тяжёлый расчёт движком ЗП не должен задержать план.
    if (!opts.dryRun) {
        await ensureLeadShares().catch((e: any) => console.warn('[sales-rop] доли заявок не пересчитаны:', e?.message));
    }

    return {
        date: today,
        managers: preview.length,
        tasks: rows.length,
        // Что решил ИИ-РОП и что срезали сторожа: видно в ответе крона и в
        // теневом режиме, где план людям уходит всё ещё по правилам.
        chief: chiefLog,
        crmSet,
        notesWritten,
        notesSkipped,
        sent,
        preview: messages,
        failures,
        orderIds: Array.from(new Set(planned.map((t) => Number(t.orderId)).filter((id) => Number.isFinite(id)))),
    };
}

/**
 * Ключ задачи в плане дня.
 *
 * «Один заказ в день» перестало быть правдой: у касаний клиента заказа нет, и
 * все они ложились с order_id = 0 — запись плана падала целиком на уникальности
 * (plan_date, order_id). Заказ ключуем номером заказа, касание — менеджером и
 * клиентом: это и есть «одна и та же работа» в пределах дня.
 */
/**
 * Касание — любой след работы по заказу за день: комментарий менеджера, смена
 * статуса, перенос даты контакта, звонок или письмо. Специально широко: цель
 * не поймать за руку, а увидеть, что заказом занимались.
 */
export async function detectTouches(date: string): Promise<Map<number, string>> {
    const { data, error } = await supabase.rpc('sales_rop_touches', { p_date: date });
    if (error) throw new Error(error.message);
    return new Map((data ?? []).map((r: any) => [Number(r.order_id), String(r.touch_kind)]));
}

/**
 * Заказы, закрытые сегодня без разговора с клиентом.
 *
 * Зачем. За шестьдесят дней из 710 задач бота в производство ушло двадцать
 * заказов, а в отмену восемьдесят девять — и по половине из них перед отменой
 * не было ни одного звонка. Заказ, закрытый без разговора, — это потерянный
 * клиент, о котором мы даже не знаем, почему он ушёл.
 *
 * Это НЕ обвинение и не штраф. Привязка звонка к заказу ошибается примерно в
 * трети случаев, а позвонить могли с мобильного. Поэтому строка в отчёте
 * говорит «звонка не вижу», а не «не звонил»: разница между этими фразами —
 * разговор с человеком о его работе.
 */
export async function detectSilentCancels(
    date: string,
    orderIds: number[],
): Promise<Map<number, { statusName: string }>> {
    const result = new Map<number, { statusName: string }>();
    if (orderIds.length === 0) return result;

    // Какие статусы считаются закрытием без продажи — с доски «Статусы и
    // переходы», а не списком в коде: статусы заводит владелец, и зашитый
    // список устареет молча.
    const cancelCodes = new Map<string, string>();
    for (const row of await loadStatusDirectory({ withInactive: true })) {
        if (!/отмен|купили в другом/i.test(row.name)) continue;
        for (const code of [row.code, row.externalCode].filter(Boolean) as string[]) {
            cancelCodes.set(code, row.name);
        }
    }
    if (cancelCodes.size === 0) return result;

    const from = `${date}T00:00:00.000Z`;
    const to = `${date}T23:59:59.999Z`;

    const { data: moved } = await supabase
        .from('order_history_log')
        .select('retailcrm_order_id, new_value, occurred_at')
        .in('retailcrm_order_id', orderIds)
        .eq('field', 'status')
        .gte('occurred_at', from)
        .lte('occurred_at', to);

    const cancelled = new Map<number, string>();
    for (const row of ((moved ?? []) as any[])) {
        const code = typeof row.new_value === 'object' ? row.new_value?.code : String(row.new_value ?? '').replace(/"/g, '');
        const name = cancelCodes.get(String(code));
        if (name) cancelled.set(Number(row.retailcrm_order_id), name);
    }
    if (cancelled.size === 0) return result;

    // Был ли разговор по такому заказу за последние три дня. Три, а не один:
    // менеджер мог поговорить вчера и закрыть сегодня — это нормальная работа.
    // Звонки — через общую связь, и сразу за нужный период: время в ней это
    // время разговора, а не сопоставления.
    const ids = Array.from(cancelled.keys());
    const since = new Date(new Date(`${date}T00:00:00.000Z`).getTime() - 3 * 86_400_000).toISOString();
    const spokeOrders = new Set<number>();
    for (let i = 0; i < ids.length; i += 300) {
        const { data: links } = await supabase
            .from('call_order_link')
            .select('order_id')
            .in('order_id', ids.slice(i, i + 300))
            .gte('started_at', since);
        for (const l of ((links ?? []) as any[])) spokeOrders.add(Number(l.order_id));
    }

    for (const [orderId, statusName] of Array.from(cancelled.entries())) {
        if (!spokeOrders.has(orderId)) result.set(orderId, { statusName });
    }
    return result;
}

export type EveningResult = {
    date: string;
    checked: number;
    touched: number;
    sent: boolean;
    preview: string[];
    /** Что не собралось. Пусто — прогон прошёл целиком. */
    degraded: string[];
};

/**
 * Стадия, без которой отчёт всё-таки лучше, чем ничего.
 *
 * 02.09.2026 отчёт не ушёл целиком — ни планов, ни звонков, ни дисциплины —
 * потому что один запрос из десятка упёрся в таймаут. Молчание хуже неполного
 * отчёта: люди ждут сообщений и не знают, что случилось.
 *
 * Провал стадии не прячем: он попадает в отчёт владельцу отдельной строкой,
 * иначе неполные цифры читаются как полные.
 */
async function soft<T>(label: string, fallback: T, degraded: string[], fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (e: any) {
        degraded.push(`${label}: ${String(e?.message ?? e).slice(0, 120)}`);
        // Иначе провал виден только в телеграме и теряется через день: 6 октября
        // так пропала сверка касаний, и узнали мы о ней через сутки, по
        // ложному обвинению в разборе.
        logError('sales-rop/evening', e, { step: label });
        return fallback;
    }
}

/**
 * Досверить касания за день, если вечерний прогон их не записал.
 *
 * 6 октября сверка не прошла: `detectTouches` упала (разово — на тех же данных
 * сегодня отрабатывает за полторы секунды), `soft()` проглотила ошибку, отчёт
 * ушёл, а у всех сорока задач дня осталось пусто в `checked_at`. Наружу это не
 * вылезло никак: ни строки в журнале ошибок, ни повторной попытки. Утренний
 * разбор прочитал пустоту как «не сделано ни одной задачи» и чуть не обвинил
 * человека.
 *
 * Поэтому перед разбором день досверяется. Вызов идемпотентный: трогает только
 * строки без отметки о проверке.
 */
export async function backfillTouches(date: string): Promise<{ filled: number; reason?: string }> {
    const { data: tasks } = await supabase
        .from('sales_rop_task')
        .select('order_id')
        .eq('plan_date', date)
        .is('checked_at', null);

    const pending = (tasks ?? []) as Array<{ order_id: number }>;
    if (!pending.length) return { filled: 0 };

    let touches: Map<number, string>;
    try {
        touches = await detectTouches(date);
    } catch (e: any) {
        return { filled: 0, reason: e?.message || 'сверка касаний не отработала' };
    }

    const stamp = new Date().toISOString();
    for (const t of pending) {
        const kind = touches.get(Number(t.order_id)) ?? null;
        await supabase
            .from('sales_rop_task')
            .update({ touched: touchClosesTask(kind), touch_kind: kind, checked_at: stamp })
            .eq('plan_date', date)
            .eq('order_id', t.order_id);
    }
    return { filled: pending.length };
}

export async function runEvening(today: string, opts: { dryRun?: boolean } = {}): Promise<EveningResult> {
    const settings = await loadSettings();
    const degraded: string[] = [];

    const { data: tasks, error } = await supabase
        .from('sales_rop_task')
        .select('*')
        .eq('plan_date', today);
    if (error) throw new Error(error.message);
    // Задач может не быть — например, план не запускался или день выходной.
    // Владельцу отчёт всё равно нужен: цифры дня и звонки существуют независимо
    // от того, ставили ли мы кому-то задачи.

    // Без касаний отчёт выйдет, но все задачи будут выглядеть нетронутыми —
    // это ложь, поэтому в таком случае разбор задач не отправляем вовсе.
    const touches = await soft('касания по заказам', null as Map<number, string> | null, degraded, () =>
        detectTouches(today),
    );
    const orders = await soft('карточки заказов', [] as Awaited<ReturnType<typeof loadPresaleOrders>>, degraded, () =>
        loadPresaleOrders(),
    );
    // Сначала справочник, потом уточнение из заказов: если выборка заказов не
    // собралась, имена всё равно есть.
    const who = new Map<number | null, { name: string; tg: string }>();
    const known = await soft('справочник менеджеров', new Map(), degraded, () => loadManagerNames());
    for (const [id, v] of Array.from(known.entries())) who.set(id, v);
    for (const o of orders) who.set(o.managerId, { name: o.managerName, tg: o.telegram });

    const byManager = new Map<number | null, EveningRow[]>();
    const ownerRows: OwnerRow[] = [];
    let touchedCount = 0;

    for (const t of touches === null ? [] : (tasks as any[])) {
        const kind = touches!.get(Number(t.order_id)) ?? null;
        if (touchClosesTask(kind)) touchedCount += 1;
        const row: EveningRow = {
            orderId: Number(t.order_id),
            number: t.order_number,
            client: t.client,
            statusCode: t.status_code,
            statusName: t.status_name,
            amount: Number(t.amount),
            managerId: t.manager_id === null ? null : Number(t.manager_id),
            reasonCode: t.reason_code,
            reasonText: t.reason_text,
            weight: Number(t.weight),
            touched: touchClosesTask(kind),
            touchKind: kind,
        };
        const list = byManager.get(row.managerId) ?? [];
        list.push(row);
        byManager.set(row.managerId, list);
    }

    if (!opts.dryRun) {
        for (const [, rows] of Array.from(byManager.entries())) {
            for (const r of rows) {
                await supabase
                    .from('sales_rop_task')
                    .update({ touched: r.touched, touch_kind: r.touchKind, checked_at: new Date().toISOString() })
                    .eq('plan_date', today)
                    .eq('order_id', r.orderId);
            }
        }
    }

    // Цепочка по каждой задаче: выдана → тронута → контакт → ответ клиента →
    // движение заказа → деньги. Считается после разметки касаний и до отчётов:
    // отсюда берут цифры и отчёт, и недельный разбор.
    await soft('результаты задач', { rows: 0, byStatus: {} }, degraded, () => computeTaskResults(today));

    const facts = await soft('цифры дня', '', degraded, () => dayFacts(today, settings.monthPlan));
    const preview = facts ? [facts] : [];

    // Срез по звонкам — каждому в личку, вместе с его разбором задач. В общий
    // чат это не идёт: сравнивать людей по числу звонков бессмысленно, у одного
    // крупные сделки и длинные разговоры, у другого поток мелких.
    const [{ data: callRows }, { data: baseRows }] = await soft(
        'срез по звонкам',
        [{ data: [] }, { data: [] }] as any[],
        degraded,
        () =>
            Promise.all([
                supabase.rpc('sales_rop_call_day', { p_date: today }),
                supabase.rpc('sales_rop_call_baseline', { p_days: 14 }),
            ]),
    );
    const callsById = new Map(((callRows ?? []) as any[]).map((r) => [String(r.manager_id), r]));
    const baseById = new Map(((baseRows ?? []) as any[]).map((r) => [String(r.manager_id), r]));

    // Личные планы: своя цифра, а не общая по отделу. 13,5 млн человек на себя не
    // примеряет, свои 5 154 000 — примеряет.
    const personalPlans = await soft('личные планы', new Map<number, number>(), degraded, () =>
        loadPersonalPlans(today),
    );
    const personalSold = await soft('выручка по менеджерам', new Map<number, number>(), degraded, () =>
        loadMonthSoldByManager(today),
    );

    // Что человек за день сделал с обещаниями клиентам: переносы, просрочка,
    // пик впереди. Дату контакта используют как отметку «заказ не брошен» —
    // вечером это должно попадаться на глаза самому менеджеру, а не только РОПу.
    const { data: contactRows } = await soft(
        'даты контакта',
        { data: [] } as any,
        degraded,
        () => supabase.rpc('sales_rop_contact_dates', { p_date: today }),
    );
    const contactById = new Map(
        ((contactRows ?? []) as any[]).map((r) => [
            String(r.manager_id),
            {
                movedToday: Number(r.moved_today ?? 0),
                movedByDay: Number(r.moved_by_day ?? 0),
                overdue: Number(r.overdue ?? 0),
                peakDate: r.peak_date ? String(r.peak_date).slice(0, 10) : null,
                peakCount: Number(r.peak_count ?? 0),
            },
        ]),
    );
    // Заказы, закрытые сегодня без разговора с клиентом. Считаем по всему
    // сегодняшнему плану разом: по одному заказу за раз это полсотни запросов.
    const silentCancels = await soft(
        'закрытые без разговора',
        new Map<number, { statusName: string }>(),
        degraded,
        () => detectSilentCancels(today, ((tasks ?? []) as any[]).map((t) => Number(t.order_id))),
    );

    const workdaysLeft = workdaysLeftInMonth(today);
    // Не выходят на связь (три дня недозвона) — решает ИИ-РОП в вечернем
    // разборе (владелец 10.12.2026). Один проход звонков на весь отдел.
    const noContactBy = await findNoContact(
        today,
        Array.from(byManager.keys()).filter((m): m is number => m !== null),
    ).catch(() => new Map());
    const { data: workingRows } = await supabase.from('status_settings').select('code').eq('is_working', true);
    const workingStatuses = new Set(((workingRows ?? []) as any[]).map((r) => String(r.code)));
    for (const [managerId, rows] of Array.from(byManager.entries())) {
        const w = who.get(managerId) ?? { name: 'без менеджера', tg: '' };
        const plan = managerId === null ? null : (personalPlans.get(managerId) ?? null);
        const personal = plan
            ? formatPersonalPlan({ sold: personalSold.get(managerId as number) ?? 0, plan, workdaysLeft })
            : null;
        const own =
            formatEvening({ managerName: w.name, telegramUsername: w.tg, rows }, CRM_BASE, silentCancels) +
            (personal ? `\n\n${personal}` : '');
        const call = managerId === null ? null : callsById.get(String(managerId));
        const base = managerId === null ? null : baseById.get(String(managerId));

        // Разбор содержания: сколько из звонков были разговорами, сколько
        // закончились договорённостью и что стоит доделать. Счётчик без этого
        // обманывает — сорок звонков выглядят работой, а половина из них гудки.
        // Разговоры считаются по расшифровкам, а не по длительности: минуту
        // слушать автоответчик — не работа, и в норму это попадать не должно.
        const noContactList = managerId === null ? [] : (noContactBy.get(managerId) ?? []);
        const review =
            managerId === null ? null : await reviewCallDay(today, String(managerId), w.name, noContactList).catch(() => null);
        const noContactLines = review?.noContact?.length
            ? await applyNoContact({ decisions: review.noContact, list: noContactList, today, workingStatuses, dryRun: opts.dryRun }).catch(() => [])
            : [];

        // Клиент сказал, что потребности нет: РОП сам ставит дату следующего
        // контакта, иначе задача по нему вернётся завтра утром (доработка №77).
        const refusalText = formatRefusals(
            settings.refusalRule && review?.refusals?.length
                ? await applyRefusals({
                      refusals: review.refusals,
                      today,
                      seasonDays: settings.refusalSeasonDays,
                      yearDays: settings.refusalYearDays,
                      dryRun: opts.dryRun,
                  }).catch(() => [])
                : [],
        );

        if (call) {
            ownerRows.push({
                managerName: w.name,
                tasksTotal: rows.length,
                tasksDone: rows.filter((r) => r.touched).length,
                amountUntouched: rows.filter((r) => !r.touched).reduce((s, r) => s + r.amount, 0),
                calls: Number(call.calls_total),
                talks: review ? review.realTalks : Number(call.talks),
                machine: review?.machineCalls ?? 0,
                minutes: Number(call.talk_minutes),
            });
        }

        const contacts = managerId === null ? null : contactById.get(String(managerId)) ?? null;
        const contactsText = contacts ? formatContactDates(contacts, settings.dailyTarget) : null;

        preview.push(
            signed(
                call
                ? `${own}\n\n${formatCallDay({
                      calls: Number(call.calls_total),
                      // Подтверждённые расшифровкой, а не «дольше 20 секунд».
                      talks: review ? review.realTalks : Number(call.talks),
                      machine: review?.machineCalls,
                      noAnswer: review?.noAnswerCalls,
                      noRecord: review?.noRecordCalls,
                      outgoing: Number(call.outgoing),
                      incoming: Number(call.incoming),
                      minutes: Number(call.talk_minutes),
                      firstCall: call.first_call ?? null,
                      lastCall: call.last_call ?? null,
                      avgCalls: base ? Number(base.avg_calls) : null,
                      avgTalks: base ? Number(base.avg_talks) : null,
                      avgMinutes: base ? Number(base.avg_minutes) : null,
                      targetMinutes: settings.talkMinutesTarget,
                      targetTalks: settings.talksTarget,
                  })}${review?.text ? `\n\n${review.text}` : ''}${refusalText ? `\n\n${refusalText}` : ''}${noContactLines.length ? `\n\n📵 Не выходят на связь — решил РОП:\n${noContactLines.join('\n')}` : ''}${contactsText ? `\n\n${contactsText}` : ''}`
                : `${own}${refusalText ? `\n\n${refusalText}` : ''}${noContactLines.length ? `\n\n📵 Не выходят на связь — решил РОП:\n${noContactLines.join('\n')}` : ''}${contactsText ? `\n\n${contactsText}` : ''}`,
            ),
        );
    }

    // Дисциплина печатается каждый вечер: показатель, который видят раз в
    // неделю, ни на что не влияет — а этот прямо определяет, сколько заявок
    // человек получит завтра.
    {
        const { data: disc } = await supabase.rpc('sales_rop_discipline', { p_days: settings.disciplineDays });
        const rows = ((disc ?? []) as any[]).map((r) => {
            const w = who.get(r.manager_id === null ? null : Number(r.manager_id));
            return {
                managerName: r.manager_name || w?.name || 'без менеджера',
                telegramUsername: w?.tg || '',
                tasksTotal: Number(r.tasks_total),
                tasksTouched: Number(r.tasks_touched),
                donePct: Number(r.done_pct ?? 0),
                amountUntouched: Number(r.amount_untouched ?? 0),
            };
        });
        const text = formatDiscipline(rows, settings.disciplineWarnPct, settings.disciplineDays);
        if (text) preview.push(text);
    }

    // Менеджеры, у которых сегодня были звонки, но не было задач из плана: их
    // день тоже состоялся, и в отчёте владельцу они должны быть. Иначе выходной
    // или несработавший утренний прогон выглядит как «никто не работал».
    // Сверяем по идентификатору, а не по имени: 02.09.2026 имена не подставились,
    // все стали «без менеджера» — и одни и те же люди попали в отчёт дважды,
    // строкой с планом и строкой со звонками.
    const covered = new Set(Array.from(byManager.keys()).filter((id) => id !== null) as number[]);
    for (const [managerId, call] of Array.from(callsById.entries())) {
        if (settings.planManagerIds.length > 0 && !settings.planManagerIds.includes(Number(managerId))) continue;
        if (covered.has(Number(managerId))) continue;
        const name = who.get(Number(managerId))?.name || String((call as any).manager_name ?? '');
        if (!name) continue;

        const review = settings.reviewCalls
            ? await reviewCallDay(today, String(managerId), name).catch(() => null)
            : null;

        // Личного сообщения такому менеджеру не идёт (задач из плана у него не
        // было), но услышанный отказ всё равно должен снять клиента с ритма.
        if (settings.refusalRule && review?.refusals?.length) {
            await applyRefusals({
                refusals: review.refusals,
                today,
                seasonDays: settings.refusalSeasonDays,
                yearDays: settings.refusalYearDays,
                dryRun: opts.dryRun,
            }).catch(() => []);
        }
        ownerRows.push({
            managerName: name,
            tasksTotal: 0,
            tasksDone: 0,
            amountUntouched: 0,
            calls: Number((call as any).calls_total),
            talks: review ? review.realTalks : Number((call as any).talks),
            machine: review?.machineCalls ?? 0,
            minutes: Number((call as any).talk_minutes),
        });
    }

    // Вечерний разбор тоже уходит в личку: подробности в общем чате — это лента.
    const direct = settings.deliverPlansToDm ? await loadDirectChats() : new Map<number, string>();

    // Отчёт владельцу: отдел целиком и то, что требует его решения.
    // Менеджеры развития клиентов: обзвон, ответы, переданные заявки и деньги.
    let devReport: ClientDevReportRow[] = [];
    try {
        devReport = await loadClientDevReport(today, callsById, (id) => who.get(id)?.name, { score: !opts.dryRun });
    } catch (e: any) {
        degraded.push(`развитие клиентов: ${String(e?.message ?? e).slice(0, 120)}`);
    }
    const { data: att } = await supabase.rpc('sales_rop_attention');
    const attention = ((att ?? []) as any[])[0] ?? {};
    // Пропущенные звонки за день: сколько, с кем поговорили, кто в дозвоне
    // (ТЗ владельца 13.12.2026). Сбой сводки отчёт не роняет.
    const missedText = await missedDayStats(today).then(formatMissedStats).catch(() => '');
    const ownerBody = formatOwnerReport({
        date: today,
        header: facts,
        rows: ownerRows,
        invoicesToday: Number(/Счетов выставлено: (\d+)/.exec(facts)?.[1] ?? 0),
        overdueContacts: Number(attention.overdue_contacts ?? 0),
        overdueAmount: Number(attention.overdue_amount ?? 0),
        staleInvoices: Number(attention.stale_invoices ?? 0),
        degraded,
        development: devReport,
    });
    const ownerText = [ownerBody, missedText].filter(Boolean).join('\n\n');

    let sent = false;
    if (!opts.dryRun && settings.enabled) {
        const failures: string[] = [];
        const managerIds = Array.from(byManager.keys());
        for (let i = 0; i < managerIds.length; i += 1) {
            const managerId = managerIds[i];
            const dm = managerId === null ? undefined : direct.get(managerId);
            const text = preview[i + 1];
            if (text) {
                await sendTypedSafe('sales.evening_review_dm', text, String(managerId ?? 'без менеджера'), failures, {
                    managerId: managerId ?? null,
                    managerChatId: dm ?? null,
                    fallbackToGroup: true,
                });
            }
        }

        if (settings.ownerReport && settings.ownerChatId) {
            await sendTypedSafe('sales.owner_report', ownerText, 'отчёт владельцу', failures);
        }
        sent = true;
        if (failures.length > 0) degraded.push(`отправка: ${failures.join('; ')}`);
    }

    preview.push(ownerText);

    return { date: today, checked: (tasks as any[]).length, touched: touchedCount, sent, preview, degraded };
}

/**
 * План отдела на месяц — из «Настройки мотивации → Планы» (salary_plan), там же,
 * где его ставит владелец, и там же, откуда его берёт ведомость ЗП.
 *
 * Раньше бот читал собственную настройку month_plan: она не менялась по месяцам,
 * интерфейса не имела, и 02.09.2026 отчёт показал 13 млн, когда на сентябрь был
 * поставлен план 13,5 млн. Одна цифра в двух местах — это всегда расхождение,
 * замеченное человеком, а не системой.
 *
 * Настройка month_plan остаётся запасной: если план на месяц ещё не заведён,
 * отчёт должен выйти с прежним числом, а не с нулём.
 */
/** Личные планы менеджеров на месяц — оттуда же, из «Настройки мотивации → Планы». */
async function loadPersonalPlans(today: string): Promise<Map<number, number>> {
    const date = new Date(today);
    const { data, error } = await supabase
        .from('salary_plan')
        .select('manager_id, target')
        .eq('year', date.getUTCFullYear())
        .eq('month', date.getUTCMonth() + 1)
        .eq('metric', 'revenue_no_vat')
        .not('manager_id', 'is', null);
    if (error) return new Map();
    const out = new Map<number, number>();
    for (const r of (data ?? []) as any[]) {
        const target = Number(r.target);
        if (Number.isFinite(target) && target > 0) out.set(Number(r.manager_id), target);
    }
    return out;
}

/**
 * Сколько каждый уже сделал за месяц — из снимка зарплаты.
 *
 * Своей формулы у бота нет: правило расчёта денег одно, в движке ЗП
 * (lib/salary/month-fact.ts). До 26.10.2026 бот звал RPC со своей копией
 * формулы, и она отстала от зарплатной на скидку по заказу.
 */
async function loadMonthSoldByManager(today: string): Promise<Map<number, number>> {
    const date = new Date(today);
    const facts = await loadMonthFacts(date.getUTCFullYear(), date.getUTCMonth() + 1);
    return new Map(Array.from(facts.byManager.values()).map((f) => [f.managerId, f.revenueNoVat]));
}

/** Рабочих дней до конца месяца, не считая сегодняшний: он уже прожит. */
function workdaysLeftInMonth(today: string): number {
    const date = new Date(today);
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
    let left = 0;
    for (let d = date.getUTCDate() + 1; d <= last.getUTCDate(); d += 1) {
        const wd = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), d)).getUTCDay();
        if (wd !== 0 && wd !== 6) left += 1;
    }
    return left;
}

export async function loadMonthPlan(today: string, fallback: number): Promise<number> {
    const date = new Date(today);
    const { data, error } = await supabase
        .from('salary_plan')
        .select('target')
        .eq('year', date.getUTCFullYear())
        .eq('month', date.getUTCMonth() + 1)
        .eq('metric', 'revenue_no_vat')
        .is('manager_id', null)
        .maybeSingle();
    if (error || !data) return fallback;
    const target = Number((data as any).target);
    return Number.isFinite(target) && target > 0 ? target : fallback;
}

async function dayFacts(today: string, monthPlanFallback: number): Promise<string> {
    // База отдаёт только отбор — какие заказы вошли сегодня в «Предоплату» и в
    // производство. Деньги по ним считает движок ЗП: формула одна на всех.
    const { data, error } = await supabase.rpc('sales_rop_day_facts', { p_date: today });
    if (error) throw new Error(error.message);
    const f = (data ?? [])[0] ?? {};
    const invoiceIds = ((f.invoice_ids ?? []) as any[]).map(Number).filter(Boolean);
    const soldIds = ((f.sold_ids ?? []) as any[]).map(Number).filter(Boolean);

    const date = new Date(today);
    const [monthPlan, invoicesSum, soldSum, facts] = await Promise.all([
        loadMonthPlan(today, monthPlanFallback),
        revenueNoVatForOrders(invoiceIds, date),
        revenueNoVatForOrders(soldIds, date),
        loadMonthFacts(date.getUTCFullYear(), date.getUTCMonth() + 1),
    ]);

    // Выручка месяца — сумма снимка ЗП по всем менеджерам, та же цифра, что в
    // ведомости и в «Моём дне».
    const monthSold = Array.from(facts.byManager.values()).reduce((s, m) => s + m.revenueNoVat, 0);

    return formatEveningHeader({
        date: date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }),
        invoicesToday: invoiceIds.length,
        invoicesSum,
        soldToday: soldIds.length,
        soldSum,
        monthSold,
        monthPlan,
        workdaysLeft: workdaysLeftInMonth(today),
    });
}
