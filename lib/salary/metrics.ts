import { supabase } from '@/utils/supabase';
import { getConfigForPeriod, type SalaryConfig } from '@/lib/salary/config';

// ============================================================================
// Слой сбора расчётных метрик ЗП за период. Реляционная часть — в RPC
// (salary_counted_orders / salary_client_deal_counts / salary_incoming_counts),
// парсинг raw_payload и применение конфига — здесь. Метрики возвращают СЫРЫЕ
// числа; перевод в деньги (тиры, формула) — в движке (lib/salary/engine.ts).
// ============================================================================

export type OrderType = 'new' | 'permanent';

export interface CountedOrderRow {
    order_id: number;
    number: string | null; // номер заказа, как его видит человек («900072»)
    manager_id: number | null;
    client_id: number | null;
    client_name: string | null;
    entered_at: string;
    totalsumm: number | null;
    order_method: string | null;
    typ_castomer: string | null;
    created_at: string;
    site: string | null; // витрина-юрлиц (orders.site) — определяет ставку НДС
    items: any[] | null;
    contragent: Record<string, unknown> | null; // реквизиты контрагента — признак экспорта (НДС 0%)
}

export interface OrderFinance {
    goodsBase: number; // стоимость товаров до скидки = Σ initialPrice × qty
    discountAmount: number; // Σ discountTotal по позициям
    discountPct: number; // discountAmount / goodsBase × 100
    revenueNoVat: number; // Σ price×qty, приведённая к «без НДС»
    margin: number; // Σ (price − purchasePrice) × qty (аналитика)
}

export interface CountedOrder extends OrderFinance {
    orderId: number;
    /** Номер заказа для человека. Идентификатор заказа ему не равен: у своего
     *  заказа номер 900072 при идентификаторе 900000072. */
    number: string | null;
    managerId: number | null;
    clientId: number | null;
    clientName: string | null; // имя клиента из CRM (компания/ФИО), для отчёта
    deals: number; // сколько закрытых сделок у клиента за всё время (основа типа новый/постоянный)
    type: OrderType;
    category: string | null; // категория товара заказа (orders.customFields.typ_castomer), для блоков «по категориям»
    enteredAt: string;
    createdAt: string; // дата обращения (создания заказа) — для блока «продажа в день обращения»
    totalsumm: number; // сумма заказа (raw_payload/orders.totalsumm), для отчёта по менеджеру
    /**
     * Какая это по счёту покупка клиента НА МОМЕНТ входа заказа в производство
     * (1 = первая). Для блока «Доплата за повторную покупку». null = клиента в
     * заказе нет, номер не определить.
     */
    clientOrdinal: number | null;
}

/** Строка RPC salary_client_purchase_ordinals. */
export interface PurchaseOrdinalRow {
    order_id: number;
    client_id: number | null;
    ordinal: number;
}

/** Заказ, засчитываемый инженеру-расчётчику: сумма + длительность работы расчётчика. */
export interface EngineerOrder {
    orderId: number;
    orderSum: number; // сумма заказа (база для %)
    raschetSeconds: number | null; // время В просчёте → Согласование параметров; null = нет данных таймера
    enteredAt: string; // дата передачи в производство (период начисления)
}

/**
 * Заявка, переданная менеджером по развитию клиентов менеджеру ОП и принятая в
 * работу (история заказа, поле dev_handoff; решение владельца 13.12.2026).
 */
export interface DevHandoffMetric {
    orderId: number;
    number: string | null;
    clientName: string | null;
    /** Когда принята (или засчитана арбитром) — по ней период. */
    acceptedAt: string;
}

/** Принятая переданная заявка для расчёта (из истории заказа). */
export interface DevHandoffRow {
    order_id: number;
    order_number: string | null;
    woken_by: number;
    accepted_at: string;
    client_name?: string | null;
}

export interface ManagerMetrics {
    managerId: number;
    countedOrders: CountedOrder[];
    countsByType: Record<OrderType, number>;
    countsByCategory: Record<string, number>; // кол-во засчитанных заявок по категории товара (typ_castomer)
    revenueByCategory: Record<string, number>; // выручка без НДС по категории товара
    discountMetricValue: number | null; // значение метрики скидочной дисциплины
    qualityAvgScore: number | null; // AVG(total_score) 0–100, null если нет оценок
    qualityScriptPct: number | null; // AVG(script_score_pct), null если нет оценок
    fastContactShare: number | null; // доля заказов «в работе < 1 дня», %, null если нет оценок
    fieldsFilledShare: number | null; // доля заказов с полученным ТЗ, %, null если нет оценок
    conversion: { numerator: number; denominator: number; pct: number; eligible: boolean };
    workedDays: number | null; // отработанные дни (для пропорции оклада); null = полный месяц
    absenceDays?: number; // рабочих дней отсутствия за период (отпуск и т.п.); нет/0 — не отсутствовал
    marginTotal: number;
    /** Принятые в периоде заявки, переданные этим менеджером развития. */
    devHandoffs?: DevHandoffMetric[];
    /** Заказы по его переданным заявкам, вошедшие в производство в периоде. */
    devHandoffSales?: CountedOrder[];
    engineerOrders?: EngineerOrder[]; // ТОЛЬКО для участников-инженеров (см. collectEngineerMetrics); менеджерские блоки игнорируют
}

export interface PeriodMetrics {
    year: number;
    month: number;
    teamRevenueNoVat: number;
    managers: ManagerMetrics[];
}

// ── Чистые помощники (тестируются на реальных строках) ───────────────────────

/** Рабочих дней (пн–пт) в месяце — база для пропорции оклада и отсутствий. */
export function businessDaysInMonth(year: number, month: number): number {
    let count = 0;
    const daysInMonth = new Date(year, month, 0).getDate();
    for (let d = 1; d <= daysInMonth; d++) {
        const dow = new Date(year, month - 1, d).getDay();
        if (dow !== 0 && dow !== 6) count++;
    }
    return count;
}

/** Рабочих дней (пн–пт) в отрезке [from, to] включительно, обрезанном по месяцу. */
export function businessDaysInRange(year: number, month: number, from: string, to: string): number {
    const monthStart = new Date(year, month - 1, 1);
    const monthEnd = new Date(year, month, 0);
    const start = new Date(Math.max(new Date(`${from}T00:00:00`).getTime(), monthStart.getTime()));
    const end = new Date(Math.min(new Date(`${to}T00:00:00`).getTime(), monthEnd.getTime()));
    let count = 0;
    for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        const dow = d.getDay();
        if (dow !== 0 && dow !== 6) count++;
    }
    return count;
}

/** Делитель НДС по ставке из конфига; для none/null/неизвестного → 1. */
export function vatDivisor(vatRate: unknown, ndsRules: SalaryConfig['nds_normalization']['rules']): number {
    const num = typeof vatRate === 'number' ? vatRate : parseFloat(String(vatRate ?? ''));
    if (!Number.isFinite(num)) return 1;
    const rule = ndsRules.find((r) => r.vat_pct === num);
    return rule ? rule.divisor : 1;
}

/**
 * Иностранный (экспортный) контрагент — счёт ему выставляется без НДС.
 * Признак: любой маркер из конфига (exempt_contragent_markers) встречается в
 * реквизитах контрагента заказа. Ищем только по реквизитам, не по комментариям.
 */
export function isVatExemptContragent(
    contragent: Record<string, unknown> | null | undefined,
    markers: string[],
): boolean {
    if (!contragent || markers.length === 0) return false;
    const haystack = ['legalName', 'legalAddress', 'bank', 'bankAddress', 'INN', 'BIK']
        .map((k) => (typeof contragent[k] === 'string' ? (contragent[k] as string) : ''))
        .join(' ')
        .toLowerCase();
    if (!haystack.trim()) return false;
    // Совпадение только по границам слова: иначе «МАЙМИНСКИЙ» ловится как «Минск»,
    // а «Лунная» — как «УНН». \b в JS не работает с кириллицей, поэтому вручную.
    return markers.some((m) => {
        const esc = m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(^|[^\\p{L}\\p{N}])${esc}([^\\p{L}\\p{N}]|$)`, 'iu').test(haystack);
    });
}

/**
 * Эффективная ставка НДС заказа. Ставка из карточки позиции НЕ используется
 * (менеджеры её массово не проставляют). Без НДС: витрины из exempt_sites (ЗВТО)
 * и заказы иностранного контрагента (экспорт — счёт без НДС). Иначе default_vat_pct.
 */
export function resolveVatPct(
    site: string | null,
    policy: SalaryConfig['vat_policy'],
    contragent?: Record<string, unknown> | null,
): number {
    if (site != null && policy.exempt_sites.includes(site)) return 0;
    if (isVatExemptContragent(contragent, policy.exempt_contragent_markers ?? [])) return 0;
    return policy.default_vat_pct;
}

/**
 * Цена позиции, по которой заказ выставлен клиенту (за единицу, с НДС).
 *
 * RetailCRM отдаёт позицию двумя способами. Если есть `prices`, цена там уже
 * со скидкой — вычитать `discountTotal` второй раз нельзя. Если `prices` нет
 * (так приходят наши собственные заказы и часть выгрузки), остаётся
 * `initialPrice` — цена ДО скидки, и скидку надо снять: `discountTotal` в
 * RetailCRM — это скидка на ЕДИНИЦУ товара, не на строку.
 *
 * Проверено на 1 200 заказах за полгода: с `prices` старая и новая формулы
 * сходятся с суммой заказа одинаково (993 из 993), без `prices` новая даёт
 * 197 совпадений из 207 против 79 у старой.
 */
function itemNetPrice(it: any): number {
    const listed = it?.prices?.[0]?.price;
    if (listed != null) return Number(listed) || 0;
    const initial = Number(it?.initialPrice ?? 0) || 0;
    return initial - (Number(it?.discountTotal ?? 0) || 0);
}

/**
 * Финансовые показатели заказа из его позиций (raw_payload.items).
 * vatPct — эффективная ставка НДС заказа (по витрине, см. resolveVatPct);
 * применяется ко всем позициям единым делителем.
 *
 * totalSumm — сумма заказа из CRM. Это истина в последней инстанции: в ней уже
 * учтена скидка на весь заказ (`discountManualPercent`/`discountManualAmount`),
 * которой в позициях не видно. Σ по позициям приводим к ней пропорционально.
 *
 * Жалоба Евгении Матвеевой 13.10.2026: «суммы без НДС выше, чем суммы с НДС».
 * Так и было: скидку не вычитали вовсе, а НДС 5% её не перекрывал — по заказу
 * 53508 выходило 542 248 ₽ «без НДС» при сумме заказа 457 900 ₽.
 */
export function computeOrderFinance(
    items: any[] | null,
    vatPct: number,
    ndsRules: SalaryConfig['nds_normalization']['rules'],
    totalSumm?: number | null,
): OrderFinance {
    let goodsBase = 0;
    let net = 0;
    let purchase = 0;

    const divisor = vatDivisor(vatPct, ndsRules);
    for (const it of items ?? []) {
        const qty = Number(it?.quantity ?? 1) || 0;
        const initialPrice = Number(it?.initialPrice ?? 0) || 0;
        const purchasePrice = Number(it?.purchasePrice ?? 0) || 0;

        goodsBase += initialPrice * qty;
        net += itemNetPrice(it) * qty;
        purchase += purchasePrice * qty;
    }

    // Скидка на весь заказ видна только в его сумме — разносим её по позициям.
    const total = Number(totalSumm ?? 0) || 0;
    const scale = total > 0 && net > 0 ? total / net : 1;
    const billed = net * scale;

    const revenueNoVat = billed / divisor;
    const margin = billed - purchase;
    // Скидка — разница между прайсом и тем, что выставили: так она включает и
    // скидку на заказ целиком. Σ discountTotal по позициям её не видела.
    const discountAmount = Math.max(0, goodsBase - billed);

    const discountPct = goodsBase > 0 ? (discountAmount / goodsBase) * 100 : 0;
    return { goodsBase, discountAmount, discountPct, revenueNoVat, margin };
}

/** Тип заявки по истории клиента: новый / постоянный. Категория товара — отдельно
 *  (countsByCategory), премия за категории — добавочный блок premia_categorii. */
export function classifyOrderType(
    clientId: number | null,
    clientDeals: Map<number, number>,
    config: SalaryConfig,
): OrderType {
    const deals = clientId != null ? clientDeals.get(clientId) ?? 0 : 0;
    return deals > config.permanent_client_threshold ? 'permanent' : 'new';
}

/** Сборка метрик из уже загруженных сырых данных (без обращений к БД — тестируемо). */
export function buildPeriodMetrics(input: {
    year: number;
    month: number;
    rows: CountedOrderRow[];
    clientDeals: Map<number, number>;
    incomingByManager: Map<number, number>;
    qualityByManager: Map<number, number>;
    scriptByManager?: Map<number, number>;
    fastContactByManager?: Map<number, number>;
    fieldsByManager?: Map<number, number>;
    dutyByManager: Map<number, number>;
    workedDaysByManager?: Map<number, number>;
    absenceDaysByManager?: Map<number, number>;
    /** Номер покупки клиента по заказу (RPC salary_client_purchase_ordinals). */
    ordinalsByOrder?: Map<number, number>;
    /**
     * Все принятые переданные заявки менеджеров развития (за любой срок): по
     * ним — и премия за принятую заявку (принята в периоде), и премия за
     * продажу (заказ вошёл в производство в периоде).
     */
    devHandoffs?: DevHandoffRow[];
    config: SalaryConfig;
}): PeriodMetrics {
    const { year, month, rows, clientDeals, incomingByManager, qualityByManager, dutyByManager, config } = input;
    const ordinalsByOrder = input.ordinalsByOrder ?? new Map<number, number>();
    const workedDaysByManager = input.workedDaysByManager ?? new Map<number, number>();
    const absenceDaysByManager = input.absenceDaysByManager ?? new Map<number, number>();
    const businessDays = businessDaysInMonth(year, month);
    const scriptByManager = input.scriptByManager ?? new Map<number, number>();
    const fastContactByManager = input.fastContactByManager ?? new Map<number, number>();
    const fieldsByManager = input.fieldsByManager ?? new Map<number, number>();

    const byManager = new Map<number, CountedOrder[]>();
    let teamRevenueNoVat = 0;

    for (const row of rows) {
        // bigint из БД может прийти строкой — нормализуем, иначе ключи Map не схлопываются
        const managerId = row.manager_id == null ? null : Number(row.manager_id);
        if (managerId == null || !Number.isFinite(managerId)) continue;
        const clientId = row.client_id == null ? null : Number(row.client_id);
        const vatPct = resolveVatPct(row.site, config.vat_policy, row.contragent);
        const fin = computeOrderFinance(row.items, vatPct, config.nds_normalization.rules, row.totalsumm);
        const deals = clientId != null ? clientDeals.get(clientId) ?? 0 : 0;
        const type = classifyOrderType(clientId, clientDeals, config);
        const category = row.typ_castomer ? String(row.typ_castomer).trim() || null : null;
        const order: CountedOrder = {
            orderId: Number(row.order_id),
            number: row.number ? String(row.number).trim() || null : null,
            managerId,
            clientId,
            clientName: row.client_name ? String(row.client_name).trim() || null : null,
            deals,
            type,
            category,
            enteredAt: row.entered_at,
            createdAt: row.created_at,
            totalsumm: Number(row.totalsumm ?? 0) || 0,
            clientOrdinal: ordinalsByOrder.get(Number(row.order_id)) ?? null,
            ...fin,
        };
        teamRevenueNoVat += fin.revenueNoVat;
        const list = byManager.get(managerId) ?? [];
        list.push(order);
        byManager.set(managerId, list);
    }

    // Переданные заявки менеджеров развития. Заказ ведёт менеджер ОП (он и
    // получает свою обычную премию), менеджеру развития — сверху, по атрибуции.
    const periodStart = `${year}-${String(month).padStart(2, '0')}-01`;
    const periodEnd = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
    // День — по Москве: заявку, принятую 31-го в 23:30, считаем в этом месяце.
    const inPeriod = (iso: string | null | undefined) => {
        const t = Date.parse(String(iso ?? ''));
        if (!Number.isFinite(t)) return false;
        const d = new Date(t + 3 * 3600_000).toISOString().slice(0, 10);
        return d >= periodStart && d < periodEnd;
    };
    const handoffByManager = new Map<number, DevHandoffMetric[]>();
    const wokenByOrder = new Map<number, number>();
    for (const h of input.devHandoffs ?? []) {
        const devId = Number(h.woken_by);
        if (!Number.isFinite(devId) || devId <= 0) continue;
        wokenByOrder.set(Number(h.order_id), devId);
        if (!inPeriod(h.accepted_at)) continue;
        const list = handoffByManager.get(devId) ?? [];
        list.push({ orderId: Number(h.order_id), number: h.order_number ?? null, clientName: h.client_name ?? null, acceptedAt: h.accepted_at });
        handoffByManager.set(devId, list);
    }
    const handoffSalesByManager = new Map<number, CountedOrder[]>();
    for (const list of Array.from(byManager.values())) {
        for (const o of list) {
            const devId = wokenByOrder.get(o.orderId);
            if (!devId) continue;
            const sales = handoffSalesByManager.get(devId) ?? [];
            sales.push(o);
            handoffSalesByManager.set(devId, sales);
        }
    }

    // Менеджеры с любой активностью (засчитанные заказы ИЛИ входящие ИЛИ дежурства
    // ИЛИ переданные заявки)
    const managerIds = new Set<number>([
        ...Array.from(byManager.keys()),
        ...Array.from(incomingByManager.keys()),
        ...Array.from(dutyByManager.keys()),
        ...Array.from(handoffByManager.keys()),
        ...Array.from(handoffSalesByManager.keys()),
    ]);

    const managers: ManagerMetrics[] = [];
    for (const managerId of Array.from(managerIds)) {
        if (!managerId || managerId <= 0) continue; // отсекаем фантом (заказы без менеджера, manager_id=0/null)
        const orders = byManager.get(managerId) ?? [];
        const countsByType: Record<OrderType, number> = { new: 0, permanent: 0 };
        const countsByCategory: Record<string, number> = {};
        const revenueByCategory: Record<string, number> = {};
        let sumDiscount = 0;
        let sumGoods = 0;
        let noDiscountCount = 0;
        let marginTotal = 0;
        for (const o of orders) {
            countsByType[o.type] += 1;
            if (o.category) {
                countsByCategory[o.category] = (countsByCategory[o.category] ?? 0) + 1;
                revenueByCategory[o.category] = (revenueByCategory[o.category] ?? 0) + o.revenueNoVat;
            }
            sumDiscount += o.discountAmount;
            sumGoods += o.goodsBase;
            marginTotal += o.margin;
            if (o.discountAmount <= 0.005) noDiscountCount += 1;
        }

        // Метрика скидочной дисциплины
        let discountMetricValue: number | null = null;
        if (orders.length > 0) {
            if (config.discount_bonus.metric === 'avg_order_discount_pct') {
                discountMetricValue = sumGoods > 0 ? (sumDiscount / sumGoods) * 100 : 0;
            } else if (config.discount_bonus.metric === 'share_orders_no_discount') {
                discountMetricValue = (noDiscountCount / orders.length) * 100;
            }
        }

        const denominator = incomingByManager.get(managerId) ?? 0;
        const numerator = orders.length; // закрытые сделки месяца
        const conversion = {
            numerator,
            denominator,
            pct: denominator > 0 ? (numerator / denominator) * 100 : 0,
            eligible: denominator >= config.conv_min_zayavki,
        };

        managers.push({
            managerId,
            countedOrders: orders,
            countsByType,
            countsByCategory,
            revenueByCategory,
            discountMetricValue,
            qualityAvgScore: qualityByManager.get(managerId) ?? null,
            qualityScriptPct: scriptByManager.get(managerId) ?? null,
            fastContactShare: fastContactByManager.get(managerId) ?? null,
            fieldsFilledShare: fieldsByManager.get(managerId) ?? null,
            conversion,
            // Табель (salary_duty) — приоритетный источник: если РОП проставил дни руками,
            // они и считаются. Табеля нет → отработанные дни выводим из отсутствий
            // (рабочие дни месяца минус рабочие дни отпуска). Нет ни того, ни другого → null
            // (полный месяц, оклад не режется).
            workedDays: workedDaysByManager.has(managerId)
                ? workedDaysByManager.get(managerId)!
                : absenceDaysByManager.get(managerId)
                    ? Math.max(0, businessDays - absenceDaysByManager.get(managerId)!)
                    : null,
            absenceDays: absenceDaysByManager.get(managerId) ?? 0,
            marginTotal,
            devHandoffs: handoffByManager.get(managerId) ?? [],
            devHandoffSales: handoffSalesByManager.get(managerId) ?? [],
        });
    }

    managers.sort((a, b) => a.managerId - b.managerId);
    return { year, month, teamRevenueNoVat, managers };
}

// ── Оркестратор: грузит сырьё из БД и собирает метрики ───────────────────────

function monthBounds(year: number, month: number): { start: string; end: string } {
    const start = `${year}-${String(month).padStart(2, '0')}-01`;
    const ny = month === 12 ? year + 1 : year;
    const nm = month === 12 ? 1 : month + 1;
    const end = `${ny}-${String(nm).padStart(2, '0')}-01`;
    return { start, end };
}

/**
 * Входящие заявки за период (знаменатель конверсии) — по правилам зарплаты: без тендеров-дублей,
 * повторных заявок, «не наш товар», смет и исключённых источников. Вынесено, чтобы итоги недели
 * для РопИИ (app/api/external/tseh/sales-week) считали заявки тем же правилом, что и ЗП.
 */
export function incomingCountsRpc(start: string, end: string, config: SalaryConfig, closing: string) {
    return supabase.rpc('salary_incoming_counts', {
        p_start: start,
        p_end: end,
        p_exclusions: config.source_exclusions,
        p_dup_status: config.tender_duplicate_rule.duplicate_status,
        p_ref_statuses: config.tender_duplicate_rule.reference_statuses,
        p_req_statuses: config.request_duplicate_rule.duplicate_statuses,
        p_excluded_statuses: config.conversion_excluded_statuses,
        p_dup_reasons: config.tender_duplicate_rule.duplicate_cancel_reasons,
        p_not_our_statuses: config.not_our_product_rule.statuses,
        p_not_our_reasons: config.not_our_product_rule.cancel_reasons,
        p_reason_field: config.cancel_reason_field.code,
        p_closing: closing,
        p_est_statuses: config.estimate_rule.statuses,
        p_est_reasons: config.estimate_rule.cancel_reasons,
        p_est_patterns: config.estimate_rule.comment_patterns,
        p_est_min_conf: config.estimate_rule.min_confidence,
        p_use_history: config.tender_duplicate_rule.use_status_history ?? false,
    });
}

export async function collectPeriodMetrics(
    year: number,
    month: number,
    configArg?: SalaryConfig,
): Promise<PeriodMetrics> {
    const config = configArg ?? (await getConfigForPeriod(year, month));
    const { start, end } = monthBounds(year, month);
    const closing = config.closing_status.code;

    // 1. Засчитанные заказы периода
    const { data: rowsData, error: rowsErr } = await supabase.rpc('salary_counted_orders', {
        p_start: start,
        p_end: end,
        p_closing: closing,
        p_req_statuses: config.request_duplicate_rule.duplicate_statuses,
        p_excluded_statuses: config.conversion_excluded_statuses,
        p_not_our_statuses: config.not_our_product_rule.statuses,
        p_not_our_reasons: config.not_our_product_rule.cancel_reasons,
        p_reason_field: config.cancel_reason_field.code,
        p_dup_status: config.tender_duplicate_rule.duplicate_status,
        p_ref_statuses: config.tender_duplicate_rule.reference_statuses,
        p_dup_reasons: config.tender_duplicate_rule.duplicate_cancel_reasons,
        p_est_statuses: config.estimate_rule.statuses,
        p_est_reasons: config.estimate_rule.cancel_reasons,
        p_est_patterns: config.estimate_rule.comment_patterns,
        p_est_min_conf: config.estimate_rule.min_confidence,
        // Признак «тендер/дубль» — из истории статусов, а не только из текущего
        // (см. миграцию 20260806). Включается версией конфига, поэтому закрытые
        // периоды пересчитываются как были закрыты.
        p_use_history: config.tender_duplicate_rule.use_status_history ?? false,
    });
    if (rowsErr) throw rowsErr;
    const rows = (rowsData as CountedOrderRow[]) ?? [];

    // 1a. Номер покупки клиента по каждому заказу периода (блок «Доплата за
    //     повторную покупку»). Считается на момент входа в производство, поэтому
    //     задним числом не мигает. Сделки без записи входа в производство (история
    //     не на всю глубину) засчитываются по deal_statuses — тем же списком, что и
    //     счётчик «новый/постоянный», иначе ведомость показывала «2 сделки», а
    //     доплату за 2-ю покупку не начисляла (инцидент 54480).
    const ordinalsByOrder = new Map<number, number>();
    /**
     * Эти три запроса друг от друга не зависят, а шли по очереди: расчёт
     * открытого периода занимал почти 11 секунд и не укладывался в лимит —
     * экран «Моя зарплата» писал «расчёта пока нет», хотя расчёт есть
     * (замечание владельца 05.10.2026). Теперь они идут одновременно.
     */
    const [ordRes, incRes, scoreRes] = await Promise.all([
        supabase.rpc('salary_client_purchase_ordinals', {
            p_start: start,
            p_end: end,
            p_closing: closing,
            p_deal_statuses: config.deal_statuses,
        }),
        incomingCountsRpc(start, end, config, closing),
        supabase
            .from('okk_order_scores')
            .select('manager_id,total_score,script_score_pct,lead_in_work_lt_1_day,tz_received')
            .gte('eval_date', start)
            .lt('eval_date', end),
    ]);

    const { data: ordData, error: ordErr } = ordRes;
    if (ordErr) throw ordErr;
    for (const r of (ordData as PurchaseOrdinalRow[]) ?? []) {
        ordinalsByOrder.set(Number(r.order_id), Number(r.ordinal));
    }

    // 2. История сделок по клиентам (для new/permanent)
    const clientIds = Array.from(new Set(rows.map((r) => r.client_id).filter((x): x is number => x != null)));
    const clientDeals = new Map<number, number>();
    if (clientIds.length) {
        const { data: dealData, error: dealErr } = await supabase.rpc('salary_client_deal_counts', {
            p_client_ids: clientIds,
            p_closing: closing,
            p_deal_statuses: config.deal_statuses,
        });
        if (dealErr) throw dealErr;
        for (const d of (dealData as { client_id: number; deals: number }[]) ?? []) {
            clientDeals.set(Number(d.client_id), Number(d.deals));
        }
    }

    // 3. Входящие за период (знаменатель конверсии)
    const { data: incData, error: incErr } = incRes;
    if (incErr) throw incErr;
    const incomingByManager = new Map<number, number>();
    for (const r of (incData as { manager_id: number; incoming: number }[]) ?? []) {
        if (r.manager_id != null) incomingByManager.set(r.manager_id, Number(r.incoming));
    }

    // 4. Качество ОКК по менеджеру за период: AVG(total_score), AVG(script_score_pct),
    //    доля «в работе < 1 дня», доля с полученным ТЗ.
    const qualityByManager = new Map<number, number>();
    const scriptByManager = new Map<number, number>();
    const fastContactByManager = new Map<number, number>();
    const fieldsByManager = new Map<number, number>();
    const { data: scoreData, error: scoreErr } = scoreRes;
    if (scoreErr) throw scoreErr;
    type Agg = { sumScore: number; nScore: number; sumScript: number; nScript: number; fast: number; nFast: number; fields: number; nFields: number };
    const scoreAgg = new Map<number, Agg>();
    const getAgg = (mid: number) => {
        const a = scoreAgg.get(mid) ?? { sumScore: 0, nScore: 0, sumScript: 0, nScript: 0, fast: 0, nFast: 0, fields: 0, nFields: 0 };
        scoreAgg.set(mid, a);
        return a;
    };
    for (const s of (scoreData as any[]) ?? []) {
        if (s.manager_id == null) continue;
        const mid = Number(s.manager_id);
        const a = getAgg(mid);
        if (s.total_score != null) { a.sumScore += Number(s.total_score); a.nScore += 1; }
        if (s.script_score_pct != null) { a.sumScript += Number(s.script_score_pct); a.nScript += 1; }
        if (s.lead_in_work_lt_1_day != null) { a.fast += s.lead_in_work_lt_1_day ? 1 : 0; a.nFast += 1; }
        if (s.tz_received != null) { a.fields += s.tz_received ? 1 : 0; a.nFields += 1; }
    }
    for (const [mid, a] of Array.from(scoreAgg)) {
        if (a.nScore > 0) qualityByManager.set(mid, a.sumScore / a.nScore);
        if (a.nScript > 0) scriptByManager.set(mid, a.sumScript / a.nScript);
        if (a.nFast > 0) fastContactByManager.set(mid, (a.fast / a.nFast) * 100);
        if (a.nFields > 0) fieldsByManager.set(mid, (a.fields / a.nFields) * 100);
    }

    // 5. Дежурства и табель (отработанные дни) за период
    const dutyByManager = new Map<number, number>();
    const workedDaysByManager = new Map<number, number>();
    const { data: dutyData, error: dutyErr } = await supabase
        .from('salary_duty')
        .select('manager_id,shifts,kind')
        .gte('work_date', start)
        .lt('work_date', end);
    if (dutyErr) throw dutyErr;
    for (const d of (dutyData as { manager_id: number; shifts: number; kind: string }[]) ?? []) {
        if (d.manager_id == null) continue;
        const mid = Number(d.manager_id);
        if (d.kind === 'worked_day') {
            workedDaysByManager.set(mid, (workedDaysByManager.get(mid) ?? 0) + Number(d.shifts));
        } else {
            dutyByManager.set(mid, (dutyByManager.get(mid) ?? 0) + Number(d.shifts));
        }
    }

    // 5a. Отсутствия (отпуск и т.п.) — ЕДИНЫЙ источник: модуль распределения заявок
    // («Катерина», таблица email_intake_absences, UI «Отпуска/отсутствия»). Второго
    // журнала отпусков в ЗП не заводим: оклад режется по тем же отметкам, по которым
    // менеджер выпадает из распределения новых клиентов.
    const absenceDaysByManager = new Map<number, number>();
    const monthLastDay = new Date(year, month, 0).toISOString().slice(0, 10);
    const { data: absenceRows, error: absenceErr } = await supabase
        .from('email_intake_absences')
        .select('manager_id,start_date,end_date')
        .lte('start_date', monthLastDay)
        .gte('end_date', start);
    if (absenceErr) throw absenceErr;
    for (const a of (absenceRows as { manager_id: number; start_date: string; end_date: string }[]) ?? []) {
        if (a.manager_id == null) continue;
        const mid = Number(a.manager_id);
        const days = businessDaysInRange(year, month, String(a.start_date).slice(0, 10), String(a.end_date).slice(0, 10));
        if (days > 0) absenceDaysByManager.set(mid, (absenceDaysByManager.get(mid) ?? 0) + days);
    }

    return buildPeriodMetrics({
        year,
        month,
        rows,
        clientDeals,
        incomingByManager,
        qualityByManager,
        scriptByManager,
        fastContactByManager,
        fieldsByManager,
        dutyByManager,
        absenceDaysByManager,
        workedDaysByManager,
        ordinalsByOrder,
        devHandoffs: await loadDevHandoffs(year, month, rows.map((r) => Number(r.order_id))),
        config,
    });
}

/**
 * Принятые переданные заявки менеджеров развития — из истории заказов
 * (поле dev_handoff, lib/own-crm/dev-handoff.ts; отдельной таблицы нет).
 *
 * Берём заказы двух видов: с шагом передачи в этом месяце (премия за
 * принятую заявку) и засчитанные в месяце (премия за продажу — заявку могли
 * принять раньше). «Принята» — менеджером ОП или арбитром по спору.
 */
export async function loadDevHandoffs(year: number, month: number, countedOrderIds: number[]): Promise<DevHandoffRow[]> {
    const { handoffOrderIdsBetween, loadHandoffs } = await import('@/lib/own-crm/dev-handoff');
    const { start, end } = monthBounds(year, month);
    // Поля с запасом в сутки по краям: месяц считается по Москве (buildPeriodMetrics).
    const from = new Date(new Date(`${start}T00:00:00Z`).getTime() - 864e5).toISOString();
    const to = new Date(new Date(`${end}T00:00:00Z`).getTime() + 864e5).toISOString();
    const ids = Array.from(new Set([...(await handoffOrderIdsBetween(from, to)), ...countedOrderIds]));
    const handoffs = Array.from((await loadHandoffs(ids)).values()).filter((h) => h.state === 'accepted' && h.acceptedAt);
    if (!handoffs.length) return [];

    const names = new Map<number, string | null>();
    const hIds = handoffs.map((h) => h.orderId);
    for (let i = 0; i < hIds.length; i += 200) {
        const { data: orders } = await supabase
            .from('orders')
            .select('order_id, customer')
            .in('order_id', hIds.slice(i, i + 200));
        for (const o of (orders ?? []) as any[]) {
            names.set(Number(o.order_id), o.customer?.name ?? o.customer?.nickName ?? null);
        }
    }
    return handoffs.map((h) => ({
        order_id: h.orderId,
        order_number: h.orderNumber,
        woken_by: h.wokenBy,
        accepted_at: String(h.acceptedAt),
        client_name: names.get(h.orderId) ?? null,
    }));
}

interface EngineerOrderRow {
    order_id: number;
    item_code: string | null;
    entered_at: string;
    order_sum: number | null;
    raschet_seconds: number | null;
    created_at: string;
}

/**
 * Заказы инженеров-расчётчиков за период, сгруппированные по коду элемента
 * справочника (item_code кастом-поля инженера). Атрибуция — по customField, НЕ
 * по manager_id (RPC salary_engineer_orders). Период — по переходу в closing_status
 * (тот же, что у менеджеров), чтобы заказ падал инженеру в тот же месяц.
 */
export async function collectEngineerMetrics(
    year: number,
    month: number,
    configArg?: SalaryConfig,
): Promise<Map<string, EngineerOrder[]>> {
    const config = configArg ?? (await getConfigForPeriod(year, month));
    const { start, end } = monthBounds(year, month);
    const { data, error } = await supabase.rpc('salary_engineer_orders', {
        p_start: start,
        p_end: end,
        p_closing: config.closing_status.code,
        p_field_code: config.engineer_field.code,
        p_calc_start_status: config.engineer_calc_status.start,
        p_calc_end_status: config.engineer_calc_status.end,
    });
    if (error) throw error;

    const byItem = new Map<string, EngineerOrder[]>();
    for (const r of (data as EngineerOrderRow[]) ?? []) {
        const code = r.item_code?.trim();
        if (!code) continue;
        const arr = byItem.get(code) ?? [];
        arr.push({
            orderId: Number(r.order_id),
            orderSum: Number(r.order_sum ?? 0),
            raschetSeconds: r.raschet_seconds == null ? null : Number(r.raschet_seconds),
            enteredAt: r.entered_at,
        });
        byItem.set(code, arr);
    }
    return byItem;
}
