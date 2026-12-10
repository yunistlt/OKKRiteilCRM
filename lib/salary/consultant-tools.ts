import { supabase } from '@/utils/supabase';
import { getConfigForPeriod, type SalaryConfig } from '@/lib/salary/config';
import { businessDaysInMonth, computeManagerSalary } from '@/lib/salary/engine';
import { collectPeriodMetrics, type ManagerMetrics } from '@/lib/salary/metrics';
import { getPlansForPeriod, resolveManagerComp } from '@/lib/salary/schemes';
import { resolveManagerGrades } from '@/lib/salary/grades';
import { loadPeriodView } from '@/lib/salary/period-view';
import type { BlockComputeContext, BlockInstance, BlockContribution } from '@/lib/salary/blocks/types';
import { effectiveAmount, factorForGroup, summarizeComposition } from '@/lib/salary/composition-view';

// Read-only salary tools for the "Семён" consultant (OpenAI function calling).
// Source of truth: loadPeriodView — открытый период считается на лету, закрытый берётся
// из снимка salary_calc. Это ТЕ ЖЕ данные, что показывает «Моя зарплата»
// (app/api/salary/my/route.ts). No writes, salary engine untouched.
// Marginal value per order is derived from compose.ts:72 — total = base + (премия·K_качества + variable)·K_команды,
// so one extra order of a given type adds rates[type] × k_quality × k_team to the total.

export type SalaryToolContext = {
    retailCrmManagerId: number | null;
    defaultYear: number;
    defaultMonth: number;
};

type SalaryCalcRow = {
    total: number | null;
    oklad: number | null;
    premia_zayavki: number | null;
    k_quality: number | null;
    conv_bonus: number | null;
    discount_bonus: number | null;
    duty_pay: number | null;
    k_team: number | null;
    breakdown: any;
};

const num = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
};
const r2 = (n: number): number => Math.round(n * 100) / 100;
const mult = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 1;
};

async function loadManagerSalary(managerId: number, year: number, month: number): Promise<SalaryCalcRow | null> {
    // Единый источник: открытый период считается на лету, закрытый берётся из снимка —
    // те же данные, что видит менеджер на «Моя зарплата».
    const view = await loadPeriodView(year, month, { includeEngineers: false });
    if (view.status === 'none') return null;
    const row = view.rows.find((r) => Number(r.manager_id) === Number(managerId));
    return row ? (row as SalaryCalcRow) : null;
}

function buildConvLever(row: SalaryCalcRow, breakdown: any, totalZayavki: number, config: SalaryConfig | null) {
    if (!config) return null;

    const tiers = [...(config.conv_bonus_tiers || [])]
        .map((t) => ({ minPct: num(t.min), bonus: num(t.bonus) }))
        .sort((a, b) => a.minPct - b.minPct);
    if (!tiers.length) return null;

    const currentPct = num(breakdown.conversionPct);
    const currentConvBonus = num(row.conv_bonus);
    const minZayavki = num(config.conv_min_zayavki);
    const eligibleByVolume = totalZayavki >= minZayavki;
    // Ближайший порог, который даёт больше текущего бонуса.
    const nextTier = tiers.find((t) => t.minPct > currentPct && t.bonus > currentConvBonus) || null;

    return {
        currentConversionPct: currentPct,
        currentConvBonus: r2(currentConvBonus),
        minZayavkiForBonus: minZayavki,
        eligibleByVolume,
        tiers,
        nextTier: nextTier
            ? { minPct: nextTier.minPct, bonus: r2(nextTier.bonus), deltaConversionPct: r2(nextTier.minPct - currentPct), deltaBonus: r2(nextTier.bonus - currentConvBonus) }
            : null,
        note: 'Конв-бонус — отдельный рычаг (пороговый, не множится на K_команды). Чтобы его получить, нужно поднять конверсию до порога и закрыть минимум заявок.',
    };
}

// Начисления, которые «действуют», но до итога не доходят: премии и переменную
// часть умножают множители скобки (К_команды, К_личного плана, К_грейда…).
// Если какой-то из них ×0 — вся премия обнуляется, и объяснять надо именно это,
// а не «сделай ещё заявок» (заявки тоже умножатся на 0).
function buildComposition(breakdown: any) {
    const contributions: BlockContribution[] = Array.isArray(breakdown?.blockContributions) ? breakdown.blockContributions : [];
    if (!contributions.length) return null;
    const s = summarizeComposition(contributions);
    const blocks = contributions
        .filter((c) => c.kind !== 'multiplier')
        .map((c) => ({
            code: c.code,
            name: c.name,
            accrued: r2(num(c.amount)),
            factor: c.kind === 'penalty' ? 1 : factorForGroup(c.group, s),
            inTotal: r2(effectiveAmount(c, s)),
            explain: c.explain,
        }));
    const lost = blocks.filter((b) => b.accrued !== 0 && b.inTotal !== b.accrued);
    // Шкала множителя из схемы роли («75% скоринга → ×1,1»): на вопрос «какой
    // коэффициент даёт мой скоринг 74%» Семён отвечал «шкалы в знаниях нет»
    // (журнал, 05.11.2026), хотя она лежит в настройках. Отдаём живую шкалу.
    const tariffByCode = new Map(contributions.map((c) => [c.code, c.tariff]));
    return {
        multipliers: [...s.premiaMultipliers, ...s.bracketMultipliers].map((m) => ({
            code: m.code, name: m.name, multiplier: m.multiplier, explain: m.explain,
            scale: (tariffByCode.get(m.code) ?? []).map((t: any) => `${t.label}: ${t.value}${t.active ? ' ← сейчас' : ''}`),
        })),
        mPremia: s.mPremia,
        mBracket: s.mBracket,
        /** Множитель начисления премии до итога: 0 — премии в выплату не идут. */
        premiaFactor: r2(s.mPremia * s.mBracket),
        zeroedBy: s.zeroing.map((m) => ({ code: m.code, name: m.name, explain: m.explain })),
        blocks,
        blocksNotInTotal: lost.filter((b) => b.inTotal === 0).map((b) => b.name),
        lostAmount: r2(lost.reduce((sum, b) => sum + (b.accrued - b.inTotal), 0)),
        note: s.zeroing.length
            ? `Начислено по ставкам, но в выплату не вошло: ${r2(lost.reduce((sum, b) => sum + (b.accrued - b.inTotal), 0))} ₽ — обнуляет ${s.zeroing.map((m) => `${m.name} (${m.explain})`).join('; ')}. Пока этот множитель ×0, ни одна дополнительная заявка премию не принесёт — сначала нужно снять обнуление.`
            : 'Все начисления дошли до итога без обнулений.',
    };
}

function buildFacts(row: SalaryCalcRow, year: number, month: number, config: SalaryConfig | null) {
    const breakdown = row.breakdown || {};
    const rates = breakdown.rates || {};
    const counts = breakdown.counts || {};
    const kQuality = mult(row.k_quality);
    const kTeam = mult(row.k_team);
    const composition = buildComposition(breakdown);
    // Предельная прибавка считается по РЕАЛЬНОЙ формуле: ставка × все множители
    // над премией. При обнулённой скобке это 0 — и Семён не советует «добить заявками».
    const premiaFactor = composition ? composition.mPremia * composition.mBracket : kQuality * kTeam;
    const rateNew = num(rates.new);
    const rateOld = num(rates.permanent);
    const totalZayavki = num(counts.new) + num(counts.permanent);

    return {
        period: { year, month },
        total: r2(num(row.total)),
        oklad: r2(num(row.oklad)),
        premiaZayavki: r2(num(row.premia_zayavki)),
        convBonus: r2(num(row.conv_bonus)),
        discountBonus: r2(num(row.discount_bonus)),
        dutyPay: r2(num(row.duty_pay)),
        kQuality,
        kTeam,
        conversionPct: num(breakdown.conversionPct),
        counts: { new: num(counts.new), permanent: num(counts.permanent) },
        countedOrders: Array.isArray(breakdown.countedOrders) ? breakdown.countedOrders.length : num((breakdown.countedOrderIds || []).length),
        rateNewOrder: rateNew,
        rateOldOrder: rateOld,
        // Предельная прибавка к итогу за ОДНУ дополнительную заявку данного типа.
        marginalNew: r2(rateNew * premiaFactor),
        marginalOld: r2(rateOld * premiaFactor),
        // Рычаг конверсии (конв-бонус по порогам) — отдельный способ поднять итог.
        convLever: buildConvLever(row, breakdown, totalZayavki, config),
        composition,
        levers: `Переменная часть умножается на K_качества=${kQuality} и K_команды=${kTeam}. Рост этих коэффициентов и конверсии увеличивает выплату сильнее, чем просто число заявок.`,
        note: 'marginalNew/Old — прибавка к итогу за одну новую/постоянную заявку (ставка × все множители премии). Конв-бонус и премия за категории считаются отдельно по порогам. composition показывает, какие начисления не дошли до итога и какой множитель их обнулил — если спрашивают «почему премия не в зарплате», отвечать по нему.',
    };
}

function ordersToReach(facts: ReturnType<typeof buildFacts>, target: number) {
    const missing = r2(target - facts.total);
    if (target <= 0) {
        return { available: true, reachable: false, reason: 'Не задана корректная целевая сумма.' };
    }
    if (missing <= 0) {
        return { available: true, target: r2(target), current: facts.total, missing: 0, message: 'Цель уже достигнута или превышена.' };
    }
    const zeroedBy = facts.composition?.zeroedBy ?? [];
    if (zeroedBy.length && facts.marginalNew === 0 && facts.marginalOld === 0) {
        return {
            available: true,
            reachable: false,
            target: r2(target),
            current: facts.total,
            missing,
            blockedBy: zeroedBy,
            reason: `Заявками цель сейчас не достигается: ${zeroedBy.map((m: any) => `${m.name} ×0 (${m.explain})`).join('; ')} обнуляет всю премиальную часть. Пока этот коэффициент ×0, каждая новая заявка даёт 0 ₽ — сначала надо снять обнуление.`,
        };
    }
    const ordersNewOnly = facts.marginalNew > 0 ? Math.ceil(missing / facts.marginalNew) : null;
    const ordersOldOnly = facts.marginalOld > 0 ? Math.ceil(missing / facts.marginalOld) : null;

    // Смешанные комбинации: любая пара (new, old), где new·marginalNew + old·marginalOld ≥ missing.
    const combinations: Array<{ new: number; old: number }> = [];
    if (facts.marginalNew > 0 && facts.marginalOld > 0) {
        for (const share of [0.25, 0.5, 0.75]) {
            const fromNew = missing * share;
            const fromOld = missing - fromNew;
            combinations.push({ new: Math.ceil(fromNew / facts.marginalNew), old: Math.ceil(fromOld / facts.marginalOld) });
        }
    }

    // Подсказка по рычагу конверсии (конв-бонус): на сколько он сокращает разрыв.
    const lever = facts.convLever;
    const convOpportunity = lever?.nextTier
        ? {
            raiseConversionToPct: lever.nextTier.minPct,
            addsBonus: lever.nextTier.deltaBonus,
            requiresMinZayavki: lever.eligibleByVolume ? null : lever.minZayavkiForBonus,
            hint: lever.eligibleByVolume
                ? `Подняв конверсию до ${lever.nextTier.minPct}% (сейчас ${facts.conversionPct}%), получишь +${lever.nextTier.deltaBonus} ₽ конв-бонуса — это уменьшит число нужных заявок.`
                : `Конв-бонус начисляется только при ≥${lever.minZayavkiForBonus} заявках (сейчас меньше). Набрав минимум заявок и подняв конверсию до ${lever.nextTier.minPct}%, получишь +${lever.nextTier.deltaBonus} ₽.`,
        }
        : null;

    return {
        available: true,
        target: r2(target),
        current: facts.total,
        missing,
        marginalNew: facts.marginalNew,
        marginalOld: facts.marginalOld,
        ordersNewOnly,
        ordersOldOnly,
        equation: `${facts.marginalNew}·(новые) + ${facts.marginalOld}·(старые) ≥ ${missing}`,
        combinationsExamples: combinations,
        currentConversionPct: facts.conversionPct,
        convOpportunity,
        note: 'ordersNewOnly/OldOnly — крайние варианты (только новые / только старые). combinationsExamples — примеры смешанных комбинаций. Конв-бонус и премия за категории — отдельные рычаги.',
    };
}

// ── What-if симулятор: пересчёт настоящим движком под гипотетические вводные ──

function zeroMetrics(managerId: number): ManagerMetrics {
    return {
        managerId,
        countedOrders: [],
        countsByType: { new: 0, permanent: 0 },
        countsByCategory: {},
        revenueByCategory: {},
        discountMetricValue: null,
        qualityAvgScore: null,
        qualityScriptPct: null,
        fastContactShare: null,
        fieldsFilledShare: null,
        conversion: { numerator: 0, denominator: 0, pct: 0, eligible: false },
        workedDays: null,
        marginTotal: 0,
    };
}

async function loadCategoryNames(): Promise<Record<string, string>> {
    const { data: fieldRow } = await supabase
        .from('retailcrm_custom_fields')
        .select('dictionary')
        .eq('entity', 'order')
        .eq('code', 'typ_castomer')
        .maybeSingle();
    const dictCode = (fieldRow?.dictionary as string) || 'kategoriya_klienta';
    const { data } = await supabase
        .from('retailcrm_dictionaries')
        .select('item_code,item_name')
        .eq('entity_type', 'customField')
        .eq('dictionary_code', dictCode);
    const map: Record<string, string> = {};
    for (const r of (data as any[]) ?? []) map[r.item_code] = r.item_name;
    return map;
}

type SalaryBase = { m: ManagerMetrics; blocks: BlockInstance[]; ctx: BlockComputeContext; schemeCode: string };

/** Собирает реальную базу для what-if одного менеджера (read-only). null — менеджера нет в реестре ЗП. */
async function loadSalaryBase(managerId: number, year: number, month: number): Promise<SalaryBase | null> {
    const config = await getConfigForPeriod(year, month);
    const metrics = await collectPeriodMetrics(year, month, config);
    const asOf = `${year}-${String(month).padStart(2, '0')}-01`;
    const compMap = await resolveManagerComp(asOf);
    const comp = compMap.get(managerId);
    if (!comp) return null;
    const plans = await getPlansForPeriod(year, month);
    const categoryNames = await loadCategoryNames();
    const grades = await resolveManagerGrades(asOf);

    const m = metrics.managers.find((x) => x.managerId === managerId) ?? zeroMetrics(managerId);
    const ctx: BlockComputeContext = {
        year,
        month,
        businessDays: businessDaysInMonth(year, month),
        teamRevenueNoVat: metrics.teamRevenueNoVat,
        personalPlanTarget: plans.personal.get(managerId) ?? null,
        departmentPlanTarget: plans.department,
        managerGrade: grades.get(managerId) ?? null,
        categoryNames,
    };
    return { m, blocks: comp.blocks, ctx, schemeCode: comp.schemeCode };
}

type SalaryOverrides = {
    addNew?: number;
    addPermanent?: number;
    setConversionPct?: number;
    setQualityScore?: number;
    setTeamRevenueNoVat?: number;
};

/** Чистый пересчёт под overrides: клон метрик + computeManagerSalary. Без I/O и сайд-эффектов. */
function simulateSalary(base: SalaryBase, overrides: SalaryOverrides) {
    const baseline = computeManagerSalary(base.m, base.blocks, base.ctx, base.schemeCode);

    const m: ManagerMetrics = structuredClone(base.m);
    const applied: Record<string, number> = {};
    if (overrides.addNew) { m.countsByType.new += overrides.addNew; applied.addNew = overrides.addNew; }
    if (overrides.addPermanent) { m.countsByType.permanent += overrides.addPermanent; applied.addPermanent = overrides.addPermanent; }
    if (overrides.setConversionPct != null) { m.conversion.pct = overrides.setConversionPct; applied.setConversionPct = overrides.setConversionPct; }
    if (overrides.setQualityScore != null) { m.qualityAvgScore = overrides.setQualityScore; applied.setQualityScore = overrides.setQualityScore; }

    let ctx = base.ctx;
    if (overrides.setTeamRevenueNoVat != null) {
        ctx = { ...base.ctx, teamRevenueNoVat: overrides.setTeamRevenueNoVat };
        applied.setTeamRevenueNoVat = overrides.setTeamRevenueNoVat;
    }

    const hypo = computeManagerSalary(m, base.blocks, ctx, base.schemeCode);
    return {
        available: true,
        appliedOverrides: applied,
        baselineTotal: r2(baseline.total),
        hypotheticalTotal: r2(hypo.total),
        delta: r2(hypo.total - baseline.total),
        hypothetical: {
            total: r2(hypo.total),
            oklad: r2(hypo.oklad),
            premiaZayavki: r2(hypo.premiaZayavki),
            convBonus: r2(hypo.convBonus),
            discountBonus: r2(hypo.discountBonus),
            dutyPay: r2(hypo.dutyPay),
            kQuality: hypo.kQuality,
            kTeam: hypo.kTeam,
            counts: hypo.breakdown.counts,
            conversionPct: hypo.breakdown.conversionPct,
        },
        note: 'Пересчёт настоящим движком ЗП. K_команды зависит от выручки всего отдела (setTeamRevenueNoVat — изолированный what-if).',
    };
}

export const SALARY_TOOLS = [
    {
        type: 'function' as const,
        function: {
            name: 'get_my_salary',
            description: 'Текущий расчёт зарплаты пользователя за период (как на странице «Моя зарплата»): итого, оклад, премия за заявки, K_качества, K_команды, конверсия, число засчитанных заказов, ставки за новую/постоянную заявку и предельная прибавка за одну дополнительную заявку. Поле composition объясняет, почему начисленное по ставкам могло не попасть в выплату (какой множитель обнулил премиальную скобку) — используй его для вопросов «премия начислена, а в зарплате её нет», «показатели пропали», «почему так мало». Только зарплата текущего пользователя.',
            parameters: {
                type: 'object',
                properties: {
                    year: { type: 'integer', description: 'Год периода. По умолчанию текущий.' },
                    month: { type: 'integer', description: 'Месяц 1-12. По умолчанию текущий.' },
                },
            },
        },
    },
    {
        type: 'function' as const,
        function: {
            name: 'orders_to_reach',
            description: 'Сколько ещё новых или постоянных заявок нужно закрыть текущему пользователю, чтобы достичь целевой суммы зарплаты за период.',
            parameters: {
                type: 'object',
                properties: {
                    target_total: { type: 'number', description: 'Целевая сумма зарплаты в рублях.' },
                    year: { type: 'integer' },
                    month: { type: 'integer' },
                },
                required: ['target_total'],
            },
        },
    },
    {
        type: 'function' as const,
        function: {
            name: 'simulate_salary',
            description: 'Пересчитывает зарплату текущего пользователя под гипотетическими вводными настоящим движком (корректно учитывает пороги конв-бонуса, тиры K_качества/K_команды). Используй для ЛЮБЫХ «что если»: «если закрою N новых», «при конверсии X%», «если K_команды станет Y», сравнения сценариев. Возвращает гипотетический итог и дельту к текущему.',
            parameters: {
                type: 'object',
                properties: {
                    addNew: { type: 'integer', description: 'Добавить N новых заявок.' },
                    addPermanent: { type: 'integer', description: 'Добавить N постоянных заявок.' },
                    setConversionPct: { type: 'number', description: 'Установить конверсию в процентах.' },
                    setQualityScore: { type: 'number', description: 'Установить средний балл качества (0-100, влияет на K_качества).' },
                    setTeamRevenueNoVat: { type: 'number', description: 'Установить выручку отдела без НДС (влияет на K_команды; общекомандный показатель).' },
                    year: { type: 'integer' },
                    month: { type: 'integer' },
                },
            },
        },
    },
];

export async function executeSalaryTool(name: string, args: any, ctx: SalaryToolContext): Promise<any> {
    if (ctx.retailCrmManagerId == null) {
        return { available: false, reason: 'У пользователя не привязан менеджер RetailCRM — персональный расчёт зарплаты недоступен.' };
    }

    // manager_id ВСЕГДА из сессии (ctx) — аргументы LLM игнорируются (приватность: только своя ЗП).
    const year = Number(args?.year) || ctx.defaultYear;
    const month = Number(args?.month) || ctx.defaultMonth;

    const row = await loadManagerSalary(ctx.retailCrmManagerId, year, month);
    if (!row) {
        return { available: false, reason: `Нет сохранённого расчёта зарплаты за ${month}.${year}.`, period: { year, month } };
    }

    // Конфиг мотивации (пороги конв-бонуса и т.п.). Может бросить при неполном конфиге — тогда без рычага.
    let config: SalaryConfig | null = null;
    try {
        config = await getConfigForPeriod(year, month);
    } catch {
        config = null;
    }

    const facts = buildFacts(row, year, month, config);

    if (name === 'get_my_salary') {
        return facts.total != null ? { available: true, ...facts } : { available: false, reason: 'Расчёт пуст.' };
    }
    if (name === 'orders_to_reach') {
        return ordersToReach(facts, num(args?.target_total));
    }
    if (name === 'simulate_salary') {
        try {
            const base = await loadSalaryBase(ctx.retailCrmManagerId, year, month);
            if (!base) {
                return { available: false, reason: 'Менеджер не найден в реестре зарплаты — симуляция недоступна.' };
            }
            return simulateSalary(base, {
                addNew: Number(args?.addNew) || undefined,
                addPermanent: Number(args?.addPermanent) || undefined,
                setConversionPct: args?.setConversionPct != null ? Number(args.setConversionPct) : undefined,
                setQualityScore: args?.setQualityScore != null ? Number(args.setQualityScore) : undefined,
                setTeamRevenueNoVat: args?.setTeamRevenueNoVat != null ? Number(args.setTeamRevenueNoVat) : undefined,
            });
        } catch (e: any) {
            return { available: false, reason: `Не удалось пересчитать: ${e?.message || 'ошибка'}.` };
        }
    }
    return { available: false, reason: `Неизвестный инструмент: ${name}` };
}
