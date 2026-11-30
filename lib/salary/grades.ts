import { z } from 'zod';
import { supabase } from '@/utils/supabase';
import { collectPeriodMetrics, type ManagerMetrics } from '@/lib/salary/metrics';
import { getPlansForPeriod, resolveManagerComp } from '@/lib/salary/schemes';

// ============================================================================
// Грейды менеджеров ОП — авто-повышающийся ранг-множитель (СОСТОЯНИЕ, не блок).
// Грейд накапливается по истории: N месяцев выполнения показателей ПОДРЯД → +1
// (к более высокому = меньшему номеру), N месяцев невыполнения ПОДРЯД → −1, но
// не ниже floor. Здесь: политика (из salary_config), помесячная оценка «зачтён/
// нет» (с рангом внутри когорты), пересчёт леджера, резолв грейда «на период».
// Множитель в формуле даёт отдельный блок grade_multiplier (см. extra-blocks).
// ============================================================================

// ── Политика (salary_config['grade_policy'], effective-dated, ноль хардкода) ──

export const GRADE_CRITERION_METRICS = ['plan_attainment', 'conversion', 'okk_total_score', 'avg_check'] as const;
export type GradeCriterionMetric = (typeof GRADE_CRITERION_METRICS)[number];

export const GRADE_CRITERION_LABELS: Record<GradeCriterionMetric, string> = {
    plan_attainment: 'Выполнение личного плана',
    conversion: 'Конверсия',
    okk_total_score: 'Скоринг качества ОКК',
    avg_check: 'Средний чек',
};

const gradeCriterionSchema = z.object({
    metric: z.enum(GRADE_CRITERION_METRICS),
    mode: z.enum(['absolute', 'dept_rank']),
    comparator: z.enum(['gte', 'lte']).optional(), // для mode=absolute
    threshold: z.number().optional(), //            для mode=absolute
    rank: z.number().int().positive().optional(), // для mode=dept_rank (топ-N, по умолч. 1)
    required: z.boolean().default(true),
});

// Режим механики:
//  streak        — грейд как накопленное СОСТОЯНИЕ: N месяцев выполнения подряд → +1, невыполнения → −1.
//  monthly_prize — грейд как МЕСЯЧНЫЙ ПРИЗ: каждый месяц переустанавливается заново по итогам
//                  предыдущего. Гейт (обычно выполнение личного плана) отсекает участников,
//                  среди прошедших место определяется приоритетом показателей: 1-е место → topLevel,
//                  2-е → topLevel+1 и т.д.; не прошёл гейт → floorLevel. Никто не прошёл → все на пол.
export const GRADE_MODES = ['streak', 'monthly_prize'] as const;
export type GradeMode = (typeof GRADE_MODES)[number];

const prizeSchema = z.object({
    gate: z.object({
        metric: z.enum(GRADE_CRITERION_METRICS),
        comparator: z.enum(['gte', 'lte']).default('gte'),
        threshold: z.number(),
    }),
    // Приоритет показателей: сравниваем по первому, при равенстве — по следующему.
    tiebreak: z.array(z.enum(GRADE_CRITERION_METRICS)).min(1),
});

export const GRADE_POLICY_SCHEMA = z
    .object({
        mode: z.enum(GRADE_MODES).default('streak'), // дефолт = старое поведение (совместимость)
        floorLevel: z.number().int().positive(), // низший грейд (по умолч. 3) — ниже не падаем
        topLevel: z.number().int().positive(), //  высший грейд (по умолч. 1)
        lookbackMonths: z.number().int().positive(), // глубина анализа (только streak)
        promoteAfterMonths: z.number().int().positive(), // месяцев выполнения подряд → +1 (только streak)
        demoteAfterMonths: z.number().int().positive(), //  месяцев невыполнения подряд → −1 (только streak)
        cohort: z.enum(['scheme', 'register']), // с кем сравнивать: внутри роли или весь реестр
        criteria: z.array(gradeCriterionSchema).default([]), // критерии месяца (только streak)
        prize: prizeSchema.optional(), // параметры приза (только monthly_prize)
    })
    .superRefine((p, ctx) => {
        if (p.mode === 'streak' && p.criteria.length === 0) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['criteria'], message: 'Для режима «накопление» нужен хотя бы один критерий' });
        }
        if (p.mode === 'monthly_prize' && !p.prize) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['prize'], message: 'Для режима «приз месяца» нужны гейт и приоритет показателей' });
        }
    });

export type GradeCriterion = z.infer<typeof gradeCriterionSchema>;
export type GradePolicy = z.infer<typeof GRADE_POLICY_SCHEMA>;

/** Политика грейдов на дату (последняя версия с effective_from <= asOf). Бросает, если не задана. */
export async function resolveGradePolicy(asOf: string): Promise<GradePolicy> {
    const { data, error } = await supabase
        .from('salary_config')
        .select('value,effective_from')
        .eq('key', 'grade_policy')
        .lte('effective_from', asOf)
        .order('effective_from', { ascending: false })
        .limit(1);
    if (error) throw error;
    const raw = (data as any[])?.[0]?.value;
    if (raw == null) throw new Error(`Политика грейдов (grade_policy) не задана на дату ${asOf}. Заполните в настройках.`);
    return GRADE_POLICY_SCHEMA.parse(raw);
}

/** Сохраняет новую версию политики грейдов (effective-dated) + аудит. */
export async function saveGradePolicy(params: { policy: unknown; effectiveFrom: string; actor: string | null }): Promise<void> {
    const { policy, effectiveFrom, actor } = params;
    const validated = GRADE_POLICY_SCHEMA.parse(policy);
    const { error } = await supabase
        .from('salary_config')
        .upsert({ key: 'grade_policy', value: validated, effective_from: effectiveFrom, created_by: actor }, { onConflict: 'key,effective_from' });
    if (error) throw error;
    await supabase.from('salary_audit_log').insert({ entity: 'config', entity_id: 'grade_policy', action: 'update', actor, old_value: null, new_value: validated });
}

// ── Помесячная оценка критериев ──────────────────────────────────────────────

/** Значение метрики критерия для менеджера за месяц. */
function criterionValue(metric: GradeCriterionMetric, m: ManagerMetrics, planTarget: number | null): number {
    switch (metric) {
        case 'plan_attainment': {
            const fact = m.countedOrders.reduce((s, o) => s + o.revenueNoVat, 0);
            return planTarget && planTarget > 0 ? (fact / planTarget) * 100 : 0;
        }
        case 'conversion':
            return m.conversion.pct;
        case 'okk_total_score':
            return m.qualityAvgScore ?? 0;
        case 'avg_check': {
            const n = m.countedOrders.length;
            return n > 0 ? m.countedOrders.reduce((s, o) => s + o.revenueNoVat, 0) / n : 0;
        }
    }
}

/** Значения показателей грейда из строки расчёта ЗП (те же формулы, что criterionValue).
 *  Строка — из salary_calc: снимок закрытого периода или живой расчёт открытого.. */
export function valuesFromCalcRow(breakdown: any, planTarget: number | null) {
    const orders: any[] = Array.isArray(breakdown?.countedOrders) ? breakdown.countedOrders : [];
    const revenue = orders.reduce((s, o) => s + (Number(o.revenueNoVat) || 0), 0);
    return (metric: GradeCriterionMetric): number => {
        switch (metric) {
            case 'plan_attainment':
                return planTarget && planTarget > 0 ? (revenue / planTarget) * 100 : 0;
            case 'conversion':
                return Number(breakdown?.conversionPct) || 0;
            case 'okk_total_score':
                return Number(breakdown?.qualityScore) || 0;
            case 'avg_check':
                return orders.length > 0 ? revenue / orders.length : 0;
        }
    };
}

export interface CriterionEval {
    metric: GradeCriterionMetric;
    label: string;
    mode: 'absolute' | 'dept_rank';
    value: number;
    passed: boolean;
    required: boolean;
    rank?: number; // для dept_rank — позиция в когорте (1 = лучший)
    cutoff?: number; // для dept_rank — порог попадания в топ-N
    threshold?: number; // для absolute
    comparator?: 'gte' | 'lte';
}

export interface ManagerMonthEval {
    managerId: number;
    schemeCode: string | null;
    qualified: boolean;
    criteria: CriterionEval[];
}

/**
 * Оценка одного месяца по всем менеджерам реестра: для dept_rank-критериев
 * ранжируем внутри когорты (роль или весь реестр), для absolute — по порогу.
 * Месяц «зачтён», если пройдены ВСЕ обязательные (required) критерии.
 */
export function evaluateMonth(
    policy: GradePolicy,
    managers: ManagerMetrics[],
    comp: Map<number, { schemeCode: string }>,
    planByManager: Map<number, number>,
): ManagerMonthEval[] {
    // только менеджеры реестра (с назначенной схемой) участвуют в грейдах
    const regManagers = managers.filter((m) => comp.has(m.managerId));
    const cohortKey = (managerId: number) =>
        policy.cohort === 'scheme' ? comp.get(managerId)?.schemeCode ?? '∅' : 'all';

    // предрасчёт cutoff для каждого dept_rank-критерия по каждой когорте
    const cutoffByCriterionCohort = new Map<string, number>(); // `${idx}:${cohort}` → cutoff
    policy.criteria.forEach((c, idx) => {
        if (c.mode !== 'dept_rank') return;
        const byCohort = new Map<string, number[]>();
        for (const m of regManagers) {
            const k = cohortKey(m.managerId);
            const arr = byCohort.get(k) ?? [];
            arr.push(criterionValue(c.metric, m, planByManager.get(m.managerId) ?? null));
            byCohort.set(k, arr);
        }
        const rank = c.rank ?? 1;
        for (const [k, vals] of Array.from(byCohort)) {
            const sorted = [...vals].sort((a, b) => b - a);
            // порог попадания в топ-N: значение на позиции (rank-1); меньше менеджеров → берём последнее
            const cutoff = sorted[Math.min(rank, sorted.length) - 1] ?? 0;
            cutoffByCriterionCohort.set(`${idx}:${k}`, cutoff);
        }
    });

    const result: ManagerMonthEval[] = [];
    for (const m of regManagers) {
        const planTarget = planByManager.get(m.managerId) ?? null;
        const cohort = cohortKey(m.managerId);
        const criteria: CriterionEval[] = policy.criteria.map((c, idx) => {
            const value = criterionValue(c.metric, m, planTarget);
            const base: CriterionEval = { metric: c.metric, label: GRADE_CRITERION_LABELS[c.metric], mode: c.mode, value, passed: false, required: c.required };
            if (c.mode === 'absolute') {
                const thr = c.threshold ?? 0;
                base.threshold = thr;
                base.comparator = c.comparator ?? 'gte';
                base.passed = base.comparator === 'lte' ? value <= thr : value >= thr;
            } else {
                const cutoff = cutoffByCriterionCohort.get(`${idx}:${cohort}`) ?? 0;
                base.cutoff = cutoff;
                // быть в топ-N когорты: значение не ниже порога И положительное (нулевые метрики не «лучшие»)
                base.passed = value > 0 && value >= cutoff;
            }
            return base;
        });
        const qualified = criteria.filter((c) => c.required).every((c) => c.passed);
        result.push({ managerId: m.managerId, schemeCode: comp.get(m.managerId)?.schemeCode ?? null, qualified, criteria });
    }
    return result;
}

// ── Приз месяца (чистая логика, тестируемая) ─────────────────────────────────

export interface PrizeEntrant {
    managerId: number;
    cohort: string;
    gateValue: number;
    gatePassed: boolean;
    scores: number[]; // значения показателей в порядке приоритета (сравниваются лексикографически)
}
export interface PrizeAssignment {
    managerId: number;
    level: number;
    place: number | null; // место среди прошедших гейт (1 = приз); null — гейт не прошёл
    gatePassed: boolean;
}

/**
 * Распределение грейдов месячным призом. Гейт не прошёл → floorLevel. Прошедшие
 * сортируются по приоритету показателей (первый решает, при равенстве — следующий),
 * место k → уровень `topLevel + k - 1`, но не ниже floorLevel. Сравнение идёт
 * ВНУТРИ когорты (роль или весь реестр — задаётся политикой). При полном равенстве
 * показателей порядок детерминирован по managerId, чтобы прогон был воспроизводим.
 */
export function assignMonthlyPrize(policy: GradePolicy, entrants: PrizeEntrant[]): PrizeAssignment[] {
    const placeById = new Map<number, number>();
    const cohorts = new Set(entrants.map((e) => e.cohort));
    for (const cohort of Array.from(cohorts)) {
        const passed = entrants
            .filter((e) => e.cohort === cohort && e.gatePassed)
            .sort((a, b) => {
                const len = Math.max(a.scores.length, b.scores.length);
                for (let i = 0; i < len; i++) {
                    const diff = (b.scores[i] ?? 0) - (a.scores[i] ?? 0);
                    if (diff !== 0) return diff;
                }
                return a.managerId - b.managerId;
            });
        passed.forEach((e, i) => placeById.set(e.managerId, i + 1));
    }
    return entrants.map((e) => {
        const place = placeById.get(e.managerId) ?? null;
        const level = place == null ? policy.floorLevel : Math.min(policy.floorLevel, policy.topLevel + place - 1);
        return { managerId: e.managerId, level, place, gatePassed: e.gatePassed };
    });
}

export interface PrizeMonthEval extends PrizeAssignment {
    schemeCode: string | null;
    criteria: CriterionEval[]; // гейт + показатели приоритета (для прозрачности отчёта)
}

/**
 * Оценка месяца в режиме приза: считает гейт и показатели приоритета по реестру
 * (менеджер без метрик за месяц = нули → гейт не прошёл, уходит на пол) и раздаёт места.
 */
export function evaluatePrizeMonth(
    policy: GradePolicy,
    managers: ManagerMetrics[],
    comp: Map<number, { schemeCode: string }>,
    planByManager: Map<number, number>,
): PrizeMonthEval[] {
    const metricsById = new Map(managers.map((m) => [m.managerId, m]));
    return evaluatePrizeValues(
        policy,
        Array.from(comp.keys()).map((managerId) => {
            const m = metricsById.get(managerId);
            const planTarget = planByManager.get(managerId) ?? null;
            return {
                managerId,
                schemeCode: comp.get(managerId)?.schemeCode ?? null,
                value: (metric: GradeCriterionMetric) => (m ? criterionValue(metric, m, planTarget) : 0),
            };
        }),
    );
}

/** Вход приза: менеджер + как достать значение показателя (из метрик или из готового расчёта ЗП). */
export interface PrizeValueInput {
    managerId: number;
    schemeCode: string | null;
    value: (metric: GradeCriterionMetric) => number;
}

/**
 * Ядро приза месяца над готовыми значениями показателей. Его же зовёт табло
 * грейдов (lib/salary/grade-board.ts) поверх строк расчёта ЗП, чтобы «гонка
 * месяца» на экране и назначение при закрытии раздавали места одним и тем же кодом.
 */
export function evaluatePrizeValues(policy: GradePolicy, inputs: PrizeValueInput[]): PrizeMonthEval[] {
    const prize = policy.prize;
    if (!prize) throw new Error('Политика грейдов в режиме «приз месяца» без параметров приза (gate/tiebreak)');
    const schemeById = new Map(inputs.map((i) => [i.managerId, i.schemeCode]));
    const cohortKey = (managerId: number) => (policy.cohort === 'scheme' ? schemeById.get(managerId) ?? '∅' : 'all');
    const comparator = prize.gate.comparator ?? 'gte';

    const entrants: PrizeEntrant[] = [];
    const valuesById = new Map<number, { gate: number; scores: number[] }>();
    for (const input of inputs) {
        const managerId = input.managerId;
        const val = input.value;
        const gateValue = val(prize.gate.metric);
        const scores = prize.tiebreak.map((metric) => val(metric));
        const gatePassed = comparator === 'lte' ? gateValue <= prize.gate.threshold : gateValue >= prize.gate.threshold;
        entrants.push({ managerId, cohort: cohortKey(managerId), gateValue, gatePassed, scores });
        valuesById.set(managerId, { gate: gateValue, scores });
    }

    const assignments = assignMonthlyPrize(policy, entrants);
    return assignments.map((a) => {
        const v = valuesById.get(a.managerId)!;
        const criteria: CriterionEval[] = [
            {
                metric: prize.gate.metric,
                label: GRADE_CRITERION_LABELS[prize.gate.metric],
                mode: 'absolute',
                value: v.gate,
                passed: a.gatePassed,
                required: true,
                threshold: prize.gate.threshold,
                comparator,
            },
            ...prize.tiebreak.map((metric, i) => ({
                metric,
                label: GRADE_CRITERION_LABELS[metric],
                mode: 'dept_rank' as const,
                value: v.scores[i],
                passed: a.place === 1,
                required: false,
                rank: i + 1, // позиция показателя в приоритете, не место менеджера
            })),
        ];
        return { ...a, schemeCode: schemeById.get(a.managerId) ?? null, criteria };
    });
}

// ── Стрик-логика (чистая, тестируемая) ───────────────────────────────────────

/**
 * Решение по грейду на основе предыдущего уровня и хвоста квалификаций.
 * `qualifiedTail` — флаги «зачтён» по месяцам от ПОСЛЕДНЕГО закрытого назад
 * (index 0 = последний месяц), уже ограниченные окном lookback.
 * Повышение: длина стрика выполнений кратна promoteAfterMonths → +1 (к меньшему номеру).
 * Откат: длина стрика невыполнений кратна demoteAfterMonths → +1 к номеру, не ниже floor.
 */
export function decideGrade(
    policy: GradePolicy,
    prevLevel: number,
    qualifiedTail: boolean[],
): { level: number; change: number; qualStreak: number; failStreak: number } {
    let qualStreak = 0;
    for (const q of qualifiedTail) { if (q) qualStreak++; else break; }
    let failStreak = 0;
    for (const q of qualifiedTail) { if (!q) failStreak++; else break; }

    let level = prevLevel;
    let change = 0;
    if (qualStreak > 0 && qualStreak % policy.promoteAfterMonths === 0) {
        level = Math.max(policy.topLevel, prevLevel - 1);
        change = level - prevLevel; // -1 (или 0, если уже на потолке)
    } else if (failStreak > 0 && failStreak % policy.demoteAfterMonths === 0) {
        level = Math.min(policy.floorLevel, prevLevel + 1);
        change = level - prevLevel; // +1 (или 0, если уже на полу)
    }
    return { level, change, qualStreak, failStreak };
}

// ── Резолв грейда «на период» (для движка ЗП) ────────────────────────────────

/** Карта managerId → текущий уровень грейда на дату (последняя запись effective_from <= asOf). */
export async function resolveManagerGrades(asOf: string): Promise<Map<number, number>> {
    const { data, error } = await supabase
        .from('salary_grade')
        .select('manager_id,grade_level,effective_from')
        .lte('effective_from', asOf)
        .order('effective_from', { ascending: false });
    if (error) throw error;
    const map = new Map<number, number>();
    for (const r of (data as any[]) ?? []) {
        const mid = Number(r.manager_id);
        if (!map.has(mid)) map.set(mid, Number(r.grade_level));
    }
    return map;
}

// ── Помощники по месяцам ─────────────────────────────────────────────────────

function monthStart(year: number, month: number): string {
    return `${year}-${String(month).padStart(2, '0')}-01`;
}
function addMonths(year: number, month: number, delta: number): { year: number; month: number } {
    const idx = (year * 12 + (month - 1)) + delta;
    return { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
}

// ── Пересчёт грейдов (ядро) ──────────────────────────────────────────────────

export interface GradeRecomputeRow {
    managerId: number;
    prevLevel: number;
    newLevel: number;
    change: number;
    qualStreak: number;
    failStreak: number;
    place?: number | null; // только monthly_prize: место среди прошедших гейт
    gatePassed?: boolean; //  только monthly_prize
}
export interface GradeRecomputeResult {
    throughYear: number;
    throughMonth: number;
    effectiveFrom: string;
    mode: GradeMode;
    rows: GradeRecomputeRow[];
}

/**
 * Пересчитывает грейды по данным включительно по (throughYear, throughMonth) —
 * последнему закрытому месяцу. Грейд, выведенный из месяцев до M включительно,
 * вступает в силу с 1-го числа M+1 (закрытые периоды не мутируются). Окно
 * анализа = lookbackMonths. Идемпотентно: повторный прогон того же месяца даёт
 * ту же запись (UNIQUE(manager_id, effective_from)). Возвращает решения по реестру.
 */
export async function recomputeGrades(
    throughYear: number,
    throughMonth: number,
    actor: string | null,
): Promise<GradeRecomputeResult> {
    const throughStart = monthStart(throughYear, throughMonth);
    const policy = await resolveGradePolicy(throughStart);
    const eff = addMonths(throughYear, throughMonth, 1);
    const effectiveFrom = monthStart(eff.year, eff.month);

    if (policy.mode === 'monthly_prize') {
        return recomputeMonthlyPrize({ policy, throughYear, throughMonth, throughStart, effectiveFrom, actor });
    }

    // 1. Помесячная оценка по окну (от throughMonth назад на lookbackMonths)
    const evalByMonth: { year: number; month: number; evals: ManagerMonthEval[] }[] = [];
    for (let i = 0; i < policy.lookbackMonths; i++) {
        const { year, month } = addMonths(throughYear, throughMonth, -i);
        const asOf = monthStart(year, month);
        const [pm, compMap, plans] = await Promise.all([
            collectPeriodMetrics(year, month),
            resolveManagerComp(asOf),
            getPlansForPeriod(year, month),
        ]);
        const comp = new Map(Array.from(compMap.values()).map((c) => [c.managerId, { schemeCode: c.schemeCode }]));
        const evals = evaluateMonth(policy, pm.managers, comp, plans.personal);
        evalByMonth.push({ year, month, evals });
        // кэш оценок (прозрачность отчёта)
        const rows = evals.map((e) => ({ year, month, manager_id: e.managerId, scheme_code: e.schemeCode, qualified: e.qualified, detail: e.criteria }));
        if (rows.length) {
            const { error } = await supabase.from('salary_grade_eval').upsert(rows, { onConflict: 'year,month,manager_id' });
            if (error) throw error;
        }
    }

    // 2. Реестр на throughMonth — кого грейдуем
    const regComp = await resolveManagerComp(throughStart);
    const managerIds = Array.from(regComp.keys());

    // 3. Предыдущий грейд (действующий В throughMonth, т.е. до effectiveFrom этого прогона)
    const prevGrades = await resolveManagerGrades(throughStart);

    // 4. Решение по каждому менеджеру + запись изменений
    const rows: GradeRecomputeRow[] = [];
    const ledgerWrites: any[] = [];
    for (const managerId of managerIds) {
        // хвост квалификаций: index 0 = последний месяц (throughMonth), дальше назад
        const tail = evalByMonth.map((mo) => mo.evals.find((e) => e.managerId === managerId)?.qualified ?? false);
        const prevLevel = prevGrades.get(managerId) ?? policy.floorLevel;
        const d = decideGrade(policy, prevLevel, tail);
        rows.push({ managerId, prevLevel, newLevel: d.level, change: d.change, qualStreak: d.qualStreak, failStreak: d.failStreak });
        if (d.change !== 0) {
            ledgerWrites.push({
                manager_id: managerId,
                grade_level: d.level,
                effective_from: effectiveFrom,
                source: 'auto',
                reason: { change: d.change, prevLevel, qualStreak: d.qualStreak, failStreak: d.failStreak, throughMonth: throughStart },
                created_by: actor,
            });
        }
    }
    if (ledgerWrites.length) {
        const { error } = await supabase.from('salary_grade').upsert(ledgerWrites, { onConflict: 'manager_id,effective_from' });
        if (error) throw error;
    }

    await supabase.from('salary_audit_log').insert({
        entity: 'grade',
        entity_id: effectiveFrom,
        action: 'recompute',
        actor,
        old_value: null,
        new_value: { throughMonth: throughStart, changed: ledgerWrites.length, managers: rows.length },
    });

    return { throughYear, throughMonth, effectiveFrom, mode: policy.mode, rows };
}

/**
 * Пересчёт в режиме «приз месяца»: смотрим ТОЛЬКО месяц M (истории не нужно —
 * грейд переустанавливается заново), пишем леджер по ВСЕМ менеджерам реестра,
 * а не только по изменившимся: грейд, не подтверждённый новым месяцем, обязан
 * скатиться на пол, поэтому строка нужна каждому и каждый месяц.
 */
async function recomputeMonthlyPrize(args: {
    policy: GradePolicy;
    throughYear: number;
    throughMonth: number;
    throughStart: string;
    effectiveFrom: string;
    actor: string | null;
}): Promise<GradeRecomputeResult> {
    const { policy, throughYear, throughMonth, throughStart, effectiveFrom, actor } = args;

    /**
     * Показатели месяца берём из расчёта ЗП, а не собираем заново из заказов.
     *
     * Закрытый месяц — из зафиксированной ведомости: грейд обязан опираться на
     * те же цифры, по которым заплатили, и это дешёвое чтение. Раньше здесь
     * заново гонялся полный сбор показателей (collectPeriodMetrics), и тогдашний
     * ежедневный крон в 8 утра по Москве на холодной базе упирался в лимит запроса 8 с:
     * весь ноябрь 2026 пересчёт падал с «statement timeout», и грейды по итогам
     * октября так и не встали. Теперь грейды назначаются при закрытии ведомости,
     * а открытый месяц (ручной пересчёт) считается живьём тем же расчётом.
     * Модуль грузим лениво: period-view → engine → grades — кольцо импортов.
     */
    const { loadPeriodView } = await import('@/lib/salary/period-view');
    const [view, compMap, plans, prevGrades] = await Promise.all([
        loadPeriodView(throughYear, throughMonth, { includeEngineers: false }),
        resolveManagerComp(throughStart),
        getPlansForPeriod(throughYear, throughMonth),
        resolveManagerGrades(throughStart),
    ]);
    const comp = new Map(Array.from(compMap.values()).map((c) => [c.managerId, { schemeCode: c.schemeCode }]));
    let evals: PrizeMonthEval[];
    if (view.status === 'none') {
        // Периода нет вовсе (месяц никто не открывал) — считаем показатели из заказов.
        const pm = await collectPeriodMetrics(throughYear, throughMonth);
        evals = evaluatePrizeMonth(policy, pm.managers, comp, plans.personal);
    } else {
        const rowById = new Map(view.rows.map((r) => [Number(r.manager_id), r]));
        evals = evaluatePrizeValues(
            policy,
            Array.from(comp.keys()).map((managerId) => {
                const row = rowById.get(managerId);
                const value = valuesFromCalcRow(row?.breakdown, plans.personal.get(managerId) ?? null);
                // Нет строки расчёта = нет показателей за месяц → нули, допуск не пройден.
                return { managerId, schemeCode: comp.get(managerId)?.schemeCode ?? null, value: row ? value : () => 0 };
            }),
        );
    }

    // кэш оценок (прозрачность отчёта): qualified = прошёл гейт
    const evalRows = evals.map((e) => ({
        year: throughYear,
        month: throughMonth,
        manager_id: e.managerId,
        scheme_code: e.schemeCode,
        qualified: e.gatePassed,
        detail: { mode: 'monthly_prize', place: e.place, level: e.level, criteria: e.criteria },
    }));
    if (evalRows.length) {
        const { error } = await supabase.from('salary_grade_eval').upsert(evalRows, { onConflict: 'year,month,manager_id' });
        if (error) throw error;
    }

    const rows: GradeRecomputeRow[] = evals.map((e) => {
        const prevLevel = prevGrades.get(e.managerId) ?? policy.floorLevel;
        return { managerId: e.managerId, prevLevel, newLevel: e.level, change: e.level - prevLevel, qualStreak: 0, failStreak: 0, place: e.place, gatePassed: e.gatePassed };
    });
    const ledgerWrites = evals.map((e) => ({
        manager_id: e.managerId,
        grade_level: e.level,
        effective_from: effectiveFrom,
        source: 'auto',
        reason: { mode: 'monthly_prize', place: e.place, gatePassed: e.gatePassed, throughMonth: throughStart },
        created_by: actor,
    }));
    if (ledgerWrites.length) {
        const { error } = await supabase.from('salary_grade').upsert(ledgerWrites, { onConflict: 'manager_id,effective_from' });
        if (error) throw error;
    }

    await supabase.from('salary_audit_log').insert({
        entity: 'grade',
        entity_id: effectiveFrom,
        action: 'recompute',
        actor,
        old_value: null,
        new_value: { mode: 'monthly_prize', throughMonth: throughStart, basis: view.status === 'closed' ? 'snapshot' : view.status === 'open' ? 'live' : 'metrics', managers: rows.length, winners: rows.filter((r) => r.place === 1).length },
    });

    return { throughYear, throughMonth, effectiveFrom, mode: policy.mode, rows };
}

// ── Ручной оверрайд и чтение для UI ──────────────────────────────────────────

/** Ручная установка грейда менеджеру с даты (запись в леджер, source='manual'). */
export async function setManagerGrade(params: { managerId: number; level: number; effectiveFrom: string; actor: string | null; note?: string }): Promise<void> {
    const { managerId, level, effectiveFrom, actor, note } = params;
    const { error } = await supabase
        .from('salary_grade')
        .upsert(
            { manager_id: managerId, grade_level: level, effective_from: effectiveFrom, source: 'manual', reason: { manual: true, note: note ?? null }, created_by: actor },
            { onConflict: 'manager_id,effective_from' },
        );
    if (error) throw error;
    await supabase.from('salary_audit_log').insert({ entity: 'grade', entity_id: String(managerId), action: 'set_manual', actor, old_value: null, new_value: { level, effectiveFrom } });
}

export interface GradeLedgerRow {
    managerId: number;
    level: number;
    effectiveFrom: string;
    source: string;
    reason: any;
}

/** История грейдов (для UI). Без фильтра — все, иначе по менеджеру. */
export async function listGradeLedger(managerId?: number): Promise<GradeLedgerRow[]> {
    let q = supabase.from('salary_grade').select('manager_id,grade_level,effective_from,source,reason').order('effective_from', { ascending: false });
    if (managerId != null) q = q.eq('manager_id', managerId);
    const { data, error } = await q;
    if (error) throw error;
    return ((data as any[]) ?? []).map((r) => ({ managerId: Number(r.manager_id), level: Number(r.grade_level), effectiveFrom: String(r.effective_from), source: r.source, reason: r.reason }));
}
