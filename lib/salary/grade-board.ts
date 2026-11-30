import { supabase } from '@/utils/supabase';
import {
    GRADE_CRITERION_LABELS,
    evaluatePrizeValues,
    resolveGradePolicy,
    valuesFromCalcRow,
    type GradeCriterionMetric,
    type GradePolicy,
} from '@/lib/salary/grades';
import { getPlansForPeriod, resolveManagerComp } from '@/lib/salary/schemes';
import type { CalcRow } from '@/lib/salary/period-view';

// ============================================================================
// Табло грейдов отдела: у кого какой грейд СЕЙЧАС и почему, плюс «гонка месяца» —
// какое место каждый занимает по текущим данным и какой грейд получит со
// следующего месяца, и как менялось выполнение плана день за днём.
//
// Ничего не пишет и сам тяжёлого не считает: берёт строки расчёта ЗП (их уже
// построил экран «Моя зарплата» или закэшированный loadPeriodView), леджер
// грейдов и кэш помесячной оценки. Места раздаёт тот же evaluatePrizeValues,
// что и ночной пересчёт, — поэтому табло и итоговый грейд не разъедутся.
// ============================================================================

export { valuesFromCalcRow };

const MONTHS_PREP = ['январе', 'феврале', 'марте', 'апреле', 'мае', 'июне', 'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре'];
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const MONTHS_NOM = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];

export interface GradeMetricValue {
    metric: GradeCriterionMetric;
    label: string;
    /** Короткая подпись для строки: «план», «ОКК». */
    short: string;
    /** Готовая к показу строка: «112%», «58», «335 083 ₽». */
    text: string;
}

export interface GradeBoardRow {
    managerId: number;
    name: string;
    isMe: boolean;
    current: {
        level: number | null;
        k: number | null;
        source: string | null; // auto | manual | seed
        /** Человеческое объяснение, откуда грейд. */
        why: string;
        /** Показатели месяца, по которому присвоен грейд (пусто — ручной/нет данных). */
        metrics: GradeMetricValue[];
        /** Прошёл ли допуск в том месяце; null — грейд не из приза (ручной, накопление). */
        gatePassed: boolean | null;
    };
    /** Гонка текущего месяца. null — режим «накопление», где места нет. */
    race: {
        place: number | null; // место среди прошедших допуск; null — не допущен
        gatePassed: boolean;
        gatePct: number; // значение допуска (обычно выполнение плана, %)
        projectedLevel: number;
        projectedK: number | null;
        metrics: GradeMetricValue[];
        /** Выполнение плана по дням месяца, % (накопительно). Пусто — нет плана. */
        series: { day: number; pct: number }[];
    } | null;
}

export interface GradeBoard {
    mode: GradePolicy['mode'];
    year: number;
    month: number;
    /** «ноябрь 2026» — месяц, в котором действуют текущие грейды. */
    monthLabel: string;
    /** «декабря» — с какого месяца вступит грейд по итогам гонки. */
    nextMonthGen: string;
    floor: number;
    top: number;
    tiers: { level: number; k: number }[];
    /** Правило одной строкой: «допуск — план ≥ 100%, дальше места по: ОКК → конверсия → средний чек». */
    rule: string;
    gateThreshold: number | null;
    daysInMonth: number;
    /** Сегодняшний день для текущего месяца (для графика), иначе последний день. */
    dayNow: number;
    /** Предупреждение, если грейды на этот месяц ещё не пересчитаны. */
    staleNote: string | null;
    rows: GradeBoardRow[];
}

function ymIndex(year: number, month: number) {
    return year * 12 + (month - 1);
}
function fromIndex(idx: number) {
    return { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
}
function monthStart(year: number, month: number) {
    return `${year}-${String(month).padStart(2, '0')}-01`;
}

function formatMetric(metric: GradeCriterionMetric, value: number): string {
    switch (metric) {
        case 'plan_attainment':
        case 'conversion':
            return `${Math.round(value).toLocaleString('ru-RU')}%`;
        case 'okk_total_score':
            return `${Math.round(value).toLocaleString('ru-RU')}`;
        case 'avg_check':
            return `${Math.round(value).toLocaleString('ru-RU')} ₽`;
    }
}

const SHORT_LABELS: Record<GradeCriterionMetric, string> = {
    plan_attainment: 'план',
    conversion: 'конверсия',
    okk_total_score: 'ОКК',
    avg_check: 'средний чек',
};

/** Выполнение плана накопительно по дням месяца (по дате передачи заказа в производство). */
export function planSeries(breakdown: any, planTarget: number | null, year: number, month: number, lastDay: number): { day: number; pct: number }[] {
    if (!planTarget || planTarget <= 0) return [];
    const byDay = new Array<number>(lastDay + 1).fill(0);
    const prefix = `${year}-${String(month).padStart(2, '0')}-`;
    for (const o of (Array.isArray(breakdown?.countedOrders) ? breakdown.countedOrders : []) as any[]) {
        const at = String(o.enteredAt ?? '');
        // Заказ вне месяца (не должен встречаться) кладём в первый день — сумма не теряется.
        const day = at.startsWith(prefix) ? Number(at.slice(8, 10)) : 1;
        if (day >= 1 && day <= lastDay) byDay[day] += Number(o.revenueNoVat) || 0;
    }
    const out: { day: number; pct: number }[] = [];
    let acc = 0;
    for (let d = 1; d <= lastDay; d++) {
        acc += byDay[d];
        out.push({ day: d, pct: Math.round((acc / planTarget) * 1000) / 10 });
    }
    return out;
}

function placeWord(place: number) {
    return `${place}-е место`;
}

/**
 * Табло грейдов за месяц (year, month). `rows` — строки расчёта ЗП этого месяца
 * (live для открытого, снимок для закрытого). `viewerId` — кто смотрит: его
 * строка помечается, а при когорте «внутри роли» показываем только его роль.
 */
export async function buildGradeBoard(args: {
    year: number;
    month: number;
    rows: CalcRow[];
    viewerId: number | null;
    today?: Date;
}): Promise<GradeBoard | null> {
    const { year, month, rows, viewerId } = args;
    const today = args.today ?? new Date();
    const asOf = monthStart(year, month);

    let policy: GradePolicy;
    try {
        policy = await resolveGradePolicy(asOf);
    } catch {
        return null; // политика не задана — грейдов нет, табло не показываем
    }

    const prev = fromIndex(ymIndex(year, month) - 1);
    const next = fromIndex(ymIndex(year, month) + 1);

    const [comp, plans, ledgerRes, evalRes, prevPeriodRes] = await Promise.all([
        resolveManagerComp(asOf),
        getPlansForPeriod(year, month),
        supabase
            .from('salary_grade')
            .select('manager_id,grade_level,effective_from,source,reason')
            .lte('effective_from', asOf)
            .order('effective_from', { ascending: false }),
        supabase
            .from('salary_grade_eval')
            .select('manager_id,year,month,qualified,detail')
            .gte('year', prev.year - 1),
        // Грейды по итогам прошлого месяца назначаются при закрытии его ведомости —
        // статус нужен, чтобы отличить «ещё не закрыли» от сбоя.
        supabase
            .from('salary_period')
            .select('status')
            .eq('year', prev.year)
            .eq('month', prev.month)
            .maybeSingle(),
    ]);
    if (ledgerRes.error) throw ledgerRes.error;
    if (evalRes.error) throw evalRes.error;

    // Грейды есть только у тех, чья схема множит на грейд. Нет блока — табло не нужно.
    const tiersByScheme = new Map<string, { level: number; k: number }[]>();
    for (const c of Array.from(comp.values())) {
        const block = c.blocks.find((b) => b.code === 'grade_multiplier');
        if (block) tiersByScheme.set(c.schemeCode, ((block.params as any)?.tiers ?? []) as { level: number; k: number }[]);
    }
    if (tiersByScheme.size === 0) return null;

    // Текущая запись леджера на месяц (последняя с effective_from <= 1-го числа).
    const ledgerById = new Map<number, any>();
    for (const r of (ledgerRes.data as any[]) ?? []) {
        const id = Number(r.manager_id);
        if (!ledgerById.has(id)) ledgerById.set(id, r);
    }
    const evalByKey = new Map<string, any>();
    for (const e of (evalRes.data as any[]) ?? []) evalByKey.set(`${e.manager_id}:${e.year}-${e.month}`, e);

    // Участники табло: строки расчёта в реестре со схемой, где есть грейд.
    const schemeOf = (r: CalcRow) => (r.breakdown?.schemeCode as string | undefined) ?? comp.get(Number(r.manager_id))?.schemeCode ?? null;
    const viewerScheme = viewerId != null ? rows.find((r) => Number(r.manager_id) === viewerId) : undefined;
    const viewerSchemeCode = viewerScheme ? schemeOf(viewerScheme) : comp.get(viewerId ?? -1)?.schemeCode ?? null;
    const boardRows = rows.filter((r) => {
        const s = schemeOf(r);
        if (!s || !tiersByScheme.has(s)) return false;
        // Сравнение идёт внутри роли — чужая роль в гонке не участвует, не путаем людей.
        if (policy.cohort === 'scheme' && viewerSchemeCode) return s === viewerSchemeCode;
        return true;
    });
    if (boardRows.length === 0) return null;

    const ids = boardRows.map((r) => Number(r.manager_id));
    const { data: mgrs } = await supabase.from('managers').select('id,first_name,last_name').in('id', ids);
    const nameById = new Map<number, string>();
    for (const m of (mgrs as any[]) ?? []) {
        nameById.set(Number(m.id), [m.first_name, m.last_name].filter(Boolean).join(' ') || `#${m.id}`);
    }

    const tiersFor = (id: number) => tiersByScheme.get(schemeOf(boardRows.find((r) => Number(r.manager_id) === id)!) ?? '') ?? [];
    const kFor = (id: number, level: number | null) => (level == null ? null : tiersFor(id).find((t) => t.level === level)?.k ?? null);

    // ── Гонка месяца (только приз месяца) ───────────────────────────────────
    const lastDay = new Date(year, month, 0).getDate();
    const isCurrent = today.getFullYear() === year && today.getMonth() + 1 === month;
    const dayNow = isCurrent ? today.getDate() : lastDay;

    const raceById = new Map<number, GradeBoardRow['race']>();
    if (policy.mode === 'monthly_prize' && policy.prize) {
        const prize = policy.prize;
        const evals = evaluatePrizeValues(
            policy,
            boardRows.map((r) => ({
                managerId: Number(r.manager_id),
                schemeCode: schemeOf(r),
                value: valuesFromCalcRow(r.breakdown, plans.personal.get(Number(r.manager_id)) ?? null),
            })),
        );
        for (const e of evals) {
            const r = boardRows.find((x) => Number(x.manager_id) === e.managerId)!;
            const plan = plans.personal.get(e.managerId) ?? null;
            const metricList: GradeCriterionMetric[] = [prize.gate.metric, ...prize.tiebreak.filter((m) => m !== prize.gate.metric)];
            const val = valuesFromCalcRow(r.breakdown, plan);
            raceById.set(e.managerId, {
                place: e.place,
                gatePassed: e.gatePassed,
                gatePct: Math.round(val(prize.gate.metric) * 10) / 10,
                projectedLevel: e.level,
                projectedK: kFor(e.managerId, e.level),
                metrics: metricList.map((m) => ({ metric: m, label: GRADE_CRITERION_LABELS[m], short: SHORT_LABELS[m], text: formatMetric(m, val(m)) })),
                series: planSeries(r.breakdown, plan, year, month, dayNow),
            });
        }
    }

    // ── Почему грейд сейчас такой ───────────────────────────────────────────
    let staleBasis: { year: number; month: number } | null = null;
    const result: GradeBoardRow[] = boardRows.map((r) => {
        const id = Number(r.manager_id);
        const led = ledgerById.get(id);
        const level = led ? Number(led.grade_level) : null;
        const reason = led?.reason ?? {};
        let why = 'грейд не назначен — множитель ×1';
        let metrics: GradeMetricValue[] = [];
        let gatePassed: boolean | null = null;

        if (led && led.source === 'manual') {
            why = `назначен вручную${reason?.note ? `: ${reason.note}` : ''}`;
        } else if (led && reason?.mode === 'monthly_prize') {
            const basisStr: string = reason.throughMonth ?? '';
            const by = Number(basisStr.slice(0, 4));
            const bm = Number(basisStr.slice(5, 7));
            const ev = evalByKey.get(`${id}:${by}-${bm}`);
            const crit: any[] = Array.isArray(ev?.detail?.criteria) ? ev.detail.criteria : [];
            metrics = crit
                .filter((c) => c?.metric in GRADE_CRITERION_LABELS)
                .map((c) => ({ metric: c.metric, label: GRADE_CRITERION_LABELS[c.metric as GradeCriterionMetric], short: SHORT_LABELS[c.metric as GradeCriterionMetric], text: formatMetric(c.metric, Number(c.value) || 0) }));
            const monthName = bm >= 1 && bm <= 12 ? MONTHS_PREP[bm - 1] : 'прошлом месяце';
            const gate = crit.find((c) => c?.mode === 'absolute');
            gatePassed = reason.gatePassed === true;
            if (reason.place != null) {
                why = `${placeWord(Number(reason.place))} в ${monthName}`;
            } else if (gate) {
                why = `в ${monthName} ${SHORT_LABELS[gate.metric as GradeCriterionMetric] ?? 'показатель'} ${formatMetric(gate.metric, Number(gate.value) || 0)} — меньше ${Math.round(Number(gate.threshold))}%, к призу не допущен`;
            } else {
                why = `в ${monthName} к призу не допущен`;
            }
            if (by && bm && ymIndex(by, bm) < ymIndex(prev.year, prev.month)) staleBasis = { year: by, month: bm };
        } else if (led && reason && 'change' in reason) {
            why = reason.change < 0 ? 'повышен за выполнение показателей несколько месяцев подряд' : reason.change > 0 ? 'понижен за невыполнение несколько месяцев подряд' : 'по накоплению месяцев';
        } else if (led) {
            why = 'стартовый грейд';
        }

        return {
            managerId: id,
            name: nameById.get(id) ?? `#${id}`,
            isMe: viewerId != null && id === viewerId,
            current: { level, k: kFor(id, level), source: led?.source ?? null, why, metrics, gatePassed },
            race: raceById.get(id) ?? null,
        };
    });

    // Порядок: по месту в гонке (призёры сверху), дальше по допуску; без гонки — по грейду.
    result.sort((a, b) => {
        if (a.race && b.race) {
            const pa = a.race.place ?? Infinity;
            const pb = b.race.place ?? Infinity;
            if (pa !== pb) return pa - pb;
            return b.race.gatePct - a.race.gatePct;
        }
        return (a.current.level ?? 99) - (b.current.level ?? 99);
    });

    const prize = policy.prize;
    const rule = policy.mode === 'monthly_prize' && prize
        ? `Допуск — ${SHORT_LABELS[prize.gate.metric]} ${prize.gate.comparator === 'lte' ? '≤' : '≥'} ${prize.gate.threshold.toLocaleString('ru-RU')}%. Среди допущенных место решают по очереди: ${prize.tiebreak.map((m) => SHORT_LABELS[m]).join(' → ')}. 1-е место — грейд ${policy.topLevel}, 2-е — ${policy.topLevel + 1}, остальные и недопущенные — ${policy.floorLevel}.`
        : `Грейд растёт за выполнение показателей ${policy.promoteAfterMonths} мес. подряд и падает за ${policy.demoteAfterMonths} мес. невыполнения.`;

    const sb = staleBasis as { year: number; month: number } | null;
    /**
     * Грейды по итогам месяца назначаются один раз — при закрытии его ведомости
     * (app/api/salary/close). Пока ведомость открыта, действует прошлый грейд — это
     * норма; закрыта, а грейдов нет — сбой назначения.
     */
    const prevClosed = (prevPeriodRes.data as any)?.status === 'closed';
    const staleNote = !sb
        ? null
        : !prevClosed
            ? `Ведомость за ${MONTHS_NOM[prev.month - 1]} ещё не закрыта — грейды по её итогам назначатся при закрытии. Пока действует грейд по итогам ${MONTHS_GEN[sb.month - 1]}.`
            : `Сбой: ведомость за ${MONTHS_NOM[prev.month - 1]} закрыта, а грейды по ней не назначены. Пока действует грейд по итогам ${MONTHS_GEN[sb.month - 1]}. Сообщите руководителю.`;

    const anyTiers = Array.from(tiersByScheme.values())[0] ?? [];
    return {
        mode: policy.mode,
        year,
        month,
        monthLabel: `${MONTHS_NOM[month - 1]} ${year}`,
        nextMonthGen: MONTHS_GEN[next.month - 1],
        floor: policy.floorLevel,
        top: policy.topLevel,
        tiers: [...(viewerSchemeCode ? tiersByScheme.get(viewerSchemeCode) ?? anyTiers : anyTiers)].sort((a, b) => a.level - b.level),
        rule,
        gateThreshold: prize?.gate.threshold ?? null,
        daysInMonth: lastDay,
        dayNow,
        staleNote,
        rows: result,
    };
}
