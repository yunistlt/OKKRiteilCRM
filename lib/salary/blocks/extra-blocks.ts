import { z } from 'zod';
import { round2, pickTier } from '@/lib/salary/blocks/tiers';
import { tierLines, thresholdLine } from '@/lib/salary/blocks/tariff';
import { fullFill, type BlockOrderRef, type BonusBlock, type DataFill } from '@/lib/salary/blocks/types';
import type { ManagerMetrics } from '@/lib/salary/metrics';

// ============================================================================
// Дополнительные блоки каталога (Фаза 2). Все — на реально существующих данных.
// Группа 'flat' = разовые/целевые бонусы, которые НЕ множатся К_качества/К_команды.
// ============================================================================

const rub = (n: number) => Math.round(Number(n) || 0).toLocaleString('ru-RU') + ' ₽';
const managerRevenue = (m: ManagerMetrics) => m.countedOrders.reduce((s, o) => s + o.revenueNoVat, 0);
const dateOnly = (s?: string) => (s ? String(s).slice(0, 10) : '');

// ── План: выполнение личного плана ──────────────────────────────────────────
const planAttainment: BonusBlock<{ thresholdPct: number; bonus: number }> = {
    code: 'plan_attainment',
    name: 'Выполнение личного плана',
    methodology: 'Бонус, если факт выручки (без НДС) достигает порога % от личного плана месяца.',
    kind: 'variable',
    group: 'flat',
    requiredMetrics: ['plan_personal', 'revenue_no_vat'],
    paramSchema: z.object({ thresholdPct: z.number().nonnegative(), bonus: z.number().nonnegative() }),
    compute(m, p, ctx) {
        const target = ctx.personalPlanTarget;
        const fact = managerRevenue(m);
        const noPlan = target == null || target <= 0;
        const att = noPlan ? 0 : (fact / target) * 100;
        const passed = !noPlan && att >= p.thresholdPct;
        const fill: DataFill = { required: 1, present: noPlan ? 0 : 1, pct: noPlan ? 0 : 1 };
        return {
            amount: round2(passed ? p.bonus : 0),
            explain: noPlan ? 'Личный план не задан → 0' : `Факт ${rub(fact)} / план ${rub(target!)} = ${Math.round(att)}% (порог ${p.thresholdPct}%) → ${passed ? rub(p.bonus) : '0'}`,
            tariff: [thresholdLine(`Выполнение личного плана ≥ ${round2(p.thresholdPct)}%`, p.bonus, passed)],
            dataFill: fill,
        };
    },
};

// ── План: ускоритель за перевыполнение ──────────────────────────────────────
const planAccelerator: BonusBlock<{ perPercent: number }> = {
    code: 'plan_accelerator',
    name: 'Ускоритель за перевыполнение плана',
    methodology: 'За каждый % сверх 100% личного плана начисляется фиксированная ставка.',
    kind: 'variable',
    group: 'flat',
    requiredMetrics: ['plan_personal', 'revenue_no_vat'],
    paramSchema: z.object({ perPercent: z.number().nonnegative() }),
    compute(m, p, ctx) {
        const target = ctx.personalPlanTarget;
        const fact = managerRevenue(m);
        const noPlan = target == null || target <= 0;
        const att = noPlan ? 0 : (fact / target) * 100;
        const over = Math.max(0, att - 100);
        const amount = round2(over * p.perPercent);
        return {
            amount,
            explain: noPlan ? 'Личный план не задан → 0' : `Факт ${rub(fact)} / план ${rub(target!)} = ${Math.round(att)}%, перевыполнение ${round2(over)}% × ${rub(p.perPercent)} = ${rub(amount)}`,
            tariff: [{ label: 'За каждый % сверх 100% личного плана', value: rub(p.perPercent), active: over > 0 }],
            dataFill: { required: 1, present: noPlan ? 0 : 1, pct: noPlan ? 0 : 1 },
        };
    },
};

// Тир коэффициента по проценту выполнения плана: { min: порог выполнения %, k: множитель }.
const tierPctK = z.object({ min: z.number().nonnegative(), k: z.number().nonnegative() });

// ── План: коэффициент по % выполнения ЛИЧНОГО плана (градуированный множитель) ──
const planCoef: BonusBlock<{ tiers: { min: number; k: number }[] }> = {
    code: 'plan_coef',
    name: 'Коэффициент по личному плану',
    methodology: 'Множитель переменной части по % выполнения личного плана: берётся тир с наибольшим порогом ≤ факт/план×100. Факт ниже самого нижнего порога → ×0 (переменная часть сгорает). Личный план не задан → ×1 (не режем).',
    kind: 'multiplier',
    group: 'variable',
    multiplierScope: 'variableBracket',
    requiredMetrics: ['plan_personal', 'revenue_no_vat'],
    paramSchema: z.object({ tiers: z.array(tierPctK).min(1) }),
    compute(m, p, ctx) {
        const target = ctx.personalPlanTarget;
        const fact = managerRevenue(m);
        const noPlan = target == null || target <= 0;
        const att = noPlan ? 0 : (fact / target) * 100;
        // Ниже самого нижнего порога тира нет — это не «×1», а 0: план не выполнен
        // даже на минимум, переменная часть сгорает (инцидент 13.10.2026: при 2%
        // плана премии выплачивались полностью, при 51% — сгорали).
        const mult = noPlan ? 1 : (pickTier(att, p.tiers)?.k ?? 0);
        return {
            multiplier: mult,
            amount: 0,
            explain: noPlan ? 'Личный план не задан → ×1' : `Факт ${rub(fact)} / план ${rub(target!)} = ${Math.round(att)}% → ×${mult}`,
            tariff: tierLines(p.tiers, (min) => `${round2(min)}% личного плана`, (t) => `×${t.k}`, noPlan ? null : att),
            dataFill: { required: 1, present: noPlan ? 0 : 1, pct: noPlan ? 0 : 1 },
        };
    },
};

// ── План отдела: коэффициент по % выполнения ОБЩЕГО плана (градуированный множитель) ──
const deptPlanCoef: BonusBlock<{ tiers: { min: number; k: number }[] }> = {
    code: 'dept_plan_coef',
    name: 'Коэффициент по плану отдела',
    methodology: 'Множитель переменной части по % выполнения плана отдела: тир с наибольшим порогом ≤ выручка отдела/план отдела×100. Факт ниже самого нижнего порога → ×0. План отдела не задан → ×1 (не режем).',
    kind: 'multiplier',
    group: 'variable',
    multiplierScope: 'variableBracket',
    requiredMetrics: ['plan_department', 'team_revenue'],
    paramSchema: z.object({ tiers: z.array(tierPctK).min(1) }),
    compute(m, p, ctx) {
        const target = ctx.departmentPlanTarget;
        const fact = ctx.teamRevenueNoVat;
        const noPlan = target == null || target <= 0;
        const att = noPlan ? 0 : (fact / target) * 100;
        const mult = noPlan ? 1 : (pickTier(att, p.tiers)?.k ?? 0);
        return {
            multiplier: mult,
            amount: 0,
            explain: noPlan ? 'План отдела не задан → ×1' : `Факт отдела ${rub(fact)} / план отдела ${rub(target!)} = ${Math.round(att)}% → ×${mult}`,
            tariff: tierLines(p.tiers, (min) => `${round2(min)}% плана отдела`, (t) => `×${t.k}`, noPlan ? null : att),
            dataFill: { required: 1, present: noPlan ? 0 : 1, pct: noPlan ? 0 : 1 },
        };
    },
};

// ── Бонус за объём выручки ──────────────────────────────────────────────────
const volumeBonus: BonusBlock<{ threshold: number; bonus: number }> = {
    code: 'volume_bonus',
    name: 'Бонус за объём выручки',
    methodology: 'Бонус, если выручка менеджера (без НДС) за месяц достигает порога.',
    kind: 'variable',
    group: 'flat',
    requiredMetrics: ['revenue_no_vat'],
    paramSchema: z.object({ threshold: z.number().nonnegative(), bonus: z.number().nonnegative() }),
    compute(m, p) {
        const rev = managerRevenue(m);
        const passed = rev >= p.threshold;
        return {
            amount: round2(passed ? p.bonus : 0),
            explain: `Выручка ${rub(rev)} ${passed ? '≥' : '<'} ${rub(p.threshold)} → ${passed ? rub(p.bonus) : '0'}`,
            tariff: [thresholdLine(`Личная выручка без НДС ≥ ${rub(p.threshold)}`, p.bonus, passed)],
            dataFill: fullFill(1),
        };
    },
};

// ── SPIFF: продажа в день обращения ─────────────────────────────────────────
const sameDaySale: BonusBlock<{ rate: number }> = {
    code: 'same_day_sale',
    name: 'Продажа в день обращения',
    methodology: 'За каждый заказ, переданный в производство в тот же календарный день, что и дата обращения (создания заказа), начисляется ставка.',
    kind: 'variable',
    group: 'flat',
    requiredMetrics: ['counted_orders', 'order_created_date'],
    paramSchema: z.object({ rate: z.number().nonnegative() }),
    compute(m, p) {
        let count = 0;
        let withDates = 0;
        for (const o of m.countedOrders) {
            if (o.createdAt && o.enteredAt) {
                withDates += 1;
                if (dateOnly(o.createdAt) === dateOnly(o.enteredAt)) count += 1;
            }
        }
        const amount = round2(count * p.rate);
        return {
            amount,
            explain: `${count} заказ(ов) в день обращения × ${rub(p.rate)} = ${rub(amount)}`,
            tariff: [{ label: 'За заказ, переданный в производство в день обращения', value: rub(p.rate), active: count > 0 }],
            dataFill: { required: m.countedOrders.length, present: withDates, pct: m.countedOrders.length ? withDates / m.countedOrders.length : 1 },
        };
    },
};

// ── Доплата за повторную покупку клиента ────────────────────────────────────
// Цель: платить не за поток заявок, а за возврат клиента — за то, что разовый
// покупатель становится постоянным. Пороги задаются списком: «за какую по счёту
// покупку сколько платим». Бизнес сам решает, платить за 2-ю, 3-ю, 6-ю или любую
// другую — блок не знает про конкретные номера, они приходят в params.
//
// Номер покупки считается на момент входа заказа в производство
// (RPC salary_client_purchase_ordinals), поэтому задним числом не меняется.
//
// Интервал между покупками намеренно НЕ проверяется (решение бизнеса, август
// 2026): важен сам факт возврата клиента, а не то, как быстро он вернулся.
const repeatClientBonus: BonusBlock<{
    tiers: { ordinal: number; bonus: number }[];
}> = {
    code: 'repeat_client_bonus',
    name: 'Доплата за повторную покупку',
    methodology:
        'За каждый заказ, который стал для клиента N-й покупкой, начисляется своя доплата. ' +
        'Номер покупки считается по всем заказам клиента, переданным в производство, на момент этого заказа. ' +
        'Список «какая покупка → сколько ₽» задаётся здесь: можно платить за 2-ю, 3-ю, 6-ю — за любые.',
    kind: 'variable',
    group: 'flat',
    requiredMetrics: ['counted_orders', 'client_purchase_ordinal'],
    paramSchema: z.object({
        tiers: z.array(z.object({ ordinal: z.number().int().positive(), bonus: z.number().nonnegative() })),
    }),
    compute(m, p) {
        const byOrdinal = new Map<number, number>();
        for (const t of p.tiers ?? []) byOrdinal.set(Number(t.ordinal), Number(t.bonus) || 0);

        let amount = 0;
        let withOrdinal = 0;
        const hits = new Map<number, number>(); // номер покупки → сколько раз засчитан
        // Заказы, давшие доплату — расшифровка «за что именно» (просьба ОП, август 2026).
        const orders: BlockOrderRef[] = [];

        for (const o of m.countedOrders) {
            if (o.clientOrdinal == null) continue;
            withOrdinal += 1;
            const bonus = byOrdinal.get(o.clientOrdinal);
            if (bonus == null) continue;
            amount += bonus;
            hits.set(o.clientOrdinal, (hits.get(o.clientOrdinal) ?? 0) + 1);
            orders.push({
                id: o.orderId,
                number: o.number,
                clientName: o.clientName,
                note: `${o.clientOrdinal}-я покупка клиента`,
                amount: bonus,
            });
        }
        orders.sort((a, b) => a.id - b.id);

        const parts = Array.from(hits.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([ord, n]) => `${n}×${ord}-я покупка (${rub(byOrdinal.get(ord) ?? 0)})`);
        const explain = parts.length
            ? `${parts.join(' + ')} = ${rub(amount)}`
            : 'Повторных покупок из списка нет → 0';

        return {
            amount: round2(amount),
            explain,
            tariff: [...(p.tiers ?? [])]
                .sort((a, b) => a.ordinal - b.ordinal)
                .map((t) => ({
                    label: `За ${t.ordinal}-ю покупку клиента`,
                    value: rub(t.bonus),
                    active: (hits.get(Number(t.ordinal)) ?? 0) > 0,
                })),
            orders,
            dataFill: {
                required: m.countedOrders.length,
                present: withOrdinal,
                pct: m.countedOrders.length ? withOrdinal / m.countedOrders.length : 1,
            },
        };
    },
};

// ── Качество ОКК: соблюдение скрипта ────────────────────────────────────────
const scriptBonus: BonusBlock<{ thresholdPct: number; bonus: number }> = {
    code: 'script_bonus',
    name: 'Бонус за соблюдение скрипта',
    methodology: 'Бонус, если средний % соблюдения скрипта (ОКК) за месяц ≥ порога.',
    kind: 'variable',
    group: 'flat',
    requiredMetrics: ['okk_script_score'],
    paramSchema: z.object({ thresholdPct: z.number().nonnegative(), bonus: z.number().nonnegative() }),
    compute(m, p) {
        const v = m.qualityScriptPct;
        const passed = v != null && v >= p.thresholdPct;
        return {
            amount: round2(passed ? p.bonus : 0),
            explain: v == null ? 'Нет оценок скрипта → 0' : `Скрипт ${Math.round(v)}% (порог ${p.thresholdPct}%) → ${passed ? rub(p.bonus) : '0'}`,
            tariff: [thresholdLine(`Соблюдение скрипта ≥ ${round2(p.thresholdPct)}%`, p.bonus, passed)],
            dataFill: { required: 1, present: v != null ? 1 : 0, pct: v != null ? 1 : 0 },
        };
    },
};

// ── Качество ОКК: скорость первого контакта ─────────────────────────────────
const fastContactBonus: BonusBlock<{ thresholdPct: number; bonus: number }> = {
    code: 'fast_contact_bonus',
    name: 'Бонус за скорость первого контакта',
    methodology: 'Бонус, если доля заказов «взято в работу < 1 дня» (ОКК) ≥ порога.',
    kind: 'variable',
    group: 'flat',
    requiredMetrics: ['okk_first_contact'],
    paramSchema: z.object({ thresholdPct: z.number().nonnegative(), bonus: z.number().nonnegative() }),
    compute(m, p) {
        const v = m.fastContactShare;
        const passed = v != null && v >= p.thresholdPct;
        return {
            amount: round2(passed ? p.bonus : 0),
            explain: v == null ? 'Нет данных по скорости → 0' : `Быстрый контакт у ${Math.round(v)}% (порог ${p.thresholdPct}%) → ${passed ? rub(p.bonus) : '0'}`,
            tariff: [thresholdLine(`Доля заявок в работе < 1 дня ≥ ${round2(p.thresholdPct)}%`, p.bonus, passed)],
            dataFill: { required: 1, present: v != null ? 1 : 0, pct: v != null ? 1 : 0 },
        };
    },
};

// ── Качество ОКК: заполнение ТЗ ─────────────────────────────────────────────
const fieldsBonus: BonusBlock<{ thresholdPct: number; bonus: number }> = {
    code: 'fields_bonus',
    name: 'Бонус за заполнение ТЗ',
    methodology: 'Бонус, если доля заказов с полученным ТЗ (ОКК) ≥ порога.',
    kind: 'variable',
    group: 'flat',
    requiredMetrics: ['okk_fields_filled'],
    paramSchema: z.object({ thresholdPct: z.number().nonnegative(), bonus: z.number().nonnegative() }),
    compute(m, p) {
        const v = m.fieldsFilledShare;
        const passed = v != null && v >= p.thresholdPct;
        return {
            amount: round2(passed ? p.bonus : 0),
            explain: v == null ? 'Нет данных по ТЗ → 0' : `ТЗ получено у ${Math.round(v)}% (порог ${p.thresholdPct}%) → ${passed ? rub(p.bonus) : '0'}`,
            tariff: [thresholdLine(`Доля заказов с полученным ТЗ ≥ ${round2(p.thresholdPct)}%`, p.bonus, passed)],
            dataFill: { required: 1, present: v != null ? 1 : 0, pct: v != null ? 1 : 0 },
        };
    },
};

// ── Грейд-коэффициент (множитель переменной части по рангу менеджера) ────────
// Грейд — авто-повышающийся ранг (см. lib/salary/grades.ts): растёт за выполнение
// показателей N месяцев подряд, откатывается за невыполнение, не ниже floor.
// Блок только ПРИМЕНЯЕТ текущий грейд (ctx.managerGrade) как множитель из тиров;
// сам пересчёт грейда — отдельная stateful-механика (cron + леджер salary_grade).
const gradeMultiplier: BonusBlock<{ tiers: { level: number; k: number }[] }> = {
    code: 'grade_multiplier',
    name: 'Грейд-коэффициент',
    methodology: 'Множитель всей переменной части по грейду менеджера. Грейд (ранг) повышается автоматически за выполнение показателей несколько месяцев подряд и откатывается за невыполнение. Грейд не назначен → ×1.',
    kind: 'multiplier',
    group: 'variable',
    multiplierScope: 'variableBracket',
    requiredMetrics: ['manager_grade'],
    paramSchema: z.object({ tiers: z.array(z.object({ level: z.number().int(), k: z.number().nonnegative() })).min(1) }),
    compute(_m, p, ctx) {
        const level = ctx.managerGrade;
        const tier = level == null ? undefined : p.tiers.find((t) => t.level === level);
        const mult = tier?.k ?? 1;
        return {
            multiplier: mult,
            amount: 0,
            explain: level == null ? 'Грейд не назначен → ×1' : `Грейд ${level} → ×${mult}`,
            tariff: [...p.tiers]
                .sort((a, b) => a.level - b.level)
                .map((t) => ({ label: `Грейд ${t.level}`, value: `×${t.k}`, active: t.level === level })),
            dataFill: { required: 1, present: level == null ? 0 : 1, pct: level == null ? 0 : 1 },
        };
    },
};

// ── Инженер-расчётчик: % от суммы заказа × K_срочности (позаказно) ───────────
// Единый самодостаточный блок: у каждого заказа своя сумма и своя длительность
// расчёта, поэтому K применяется ПОЗАКАЗНО (а не как общий множитель схемы).
//   amount = Σ по заказам( сумма × percent/100 × K )
//   норматив срочности зависит от суммы заказа (slaNormy, часы); K — из kTiers по
//   отношению факт/норма (первый tier с maxRatio ≥ ratio, иначе последний = грубая
//   просрочка). Нет данных таймера → kMissing (нейтраль, не штраф — закон
//   scoring-three-state: null = системное «нет данных»).
const raschetNorm = (sum: number, normy: { maxSum: number; normHours: number }[]): number => {
    const sorted = [...normy].sort((a, b) => a.maxSum - b.maxSum);
    for (const n of sorted) if (sum <= n.maxSum) return n.normHours;
    return sorted.length ? sorted[sorted.length - 1].normHours : 0;
};
const raschetK = (ratio: number, tiers: { maxRatio: number; k: number }[]): number => {
    const sorted = [...tiers].sort((a, b) => a.maxRatio - b.maxRatio);
    for (const t of sorted) if (ratio <= t.maxRatio) return t.k;
    return sorted.length ? sorted[sorted.length - 1].k : 1;
};

const percentZaRaschet: BonusBlock<{
    percent: number;
    slaNormy: { maxSum: number; normHours: number }[];
    kTiers: { maxRatio: number; k: number }[];
    kMissing: number;
}> = {
    code: 'procent_za_raschet',
    name: 'Процент за расчёт',
    methodology:
        'Инженеру-расчётчику: по каждому заказу сумма × % × K_срочности. K — по отношению факта времени расчёта (В просчёте → Согласование параметров заказа) к нормативу от суммы заказа; нет данных таймера → нейтральный K.',
    kind: 'base',
    group: 'base',
    scope: 'engineer',
    requiredMetrics: ['engineer_orders'],
    paramSchema: z.object({
        percent: z.number().nonnegative(),
        slaNormy: z.array(z.object({ maxSum: z.number().nonnegative(), normHours: z.number().positive() })).min(1),
        kTiers: z.array(z.object({ maxRatio: z.number().nonnegative(), k: z.number().nonnegative() })).min(1),
        kMissing: z.number().nonnegative(),
    }),
    compute(m, p) {
        const orders = m.engineerOrders ?? [];
        let amount = 0;
        let withTimer = 0;
        for (const o of orders) {
            const bare = o.orderSum * (p.percent / 100);
            let k = p.kMissing;
            if (o.raschetSeconds != null) {
                const hours = o.raschetSeconds / 3600;
                const norm = raschetNorm(o.orderSum, p.slaNormy);
                const ratio = norm > 0 ? hours / norm : 999;
                k = raschetK(ratio, p.kTiers);
                withTimer++;
            }
            amount += bare * k;
        }
        const n = orders.length;
        return {
            amount: round2(amount),
            explain: `Заказов: ${n} · ${p.percent}% от суммы · K_срочности у ${withTimer}/${n} (нет данных → ×${p.kMissing})`,
            tariff: [
                { label: 'Процент от суммы заказа', value: `${round2(p.percent)}%` },
                ...[...p.slaNormy]
                    .sort((a, b) => a.maxSum - b.maxSum)
                    .map((s) => ({ label: `Норматив расчёта: заказ до ${rub(s.maxSum)}`, value: `${round2(s.normHours)} ч` })),
                ...[...p.kTiers]
                    .sort((a, b) => a.maxRatio - b.maxRatio)
                    .map((t) => ({ label: `K_срочности: факт до ${round2(t.maxRatio)}× норматива`, value: `×${t.k}` })),
                { label: 'Нет данных таймера', value: `×${p.kMissing}`, active: withTimer < n },
            ],
            dataFill: { required: n, present: withTimer, pct: n ? withTimer / n : 1 },
        };
    },
};

// ── Менеджер по развитию клиентов: переданные заявки ────────────────────────
// Решение владельца 13.12.2026: менеджер развития будит старого клиента и
// передаёт заявку менеджеру ОП — сделку ведёт ОП. За звонки не платим, только
// за результат: принятая менеджером ОП заявка и продажа по ней. Менеджер ОП
// получает свою обычную премию, менеджеру развития — сверху (атрибуция —
// история заказа, поле dev_handoff — lib/own-crm/dev-handoff.ts). Суммы — в params схемы.
const devHandoffBonus: BonusBlock<{ rate: number }> = {
    code: 'dev_handoff_bonus',
    name: 'Премия за переданную заявку',
    methodology:
        'За каждую заявку разбуженного клиента, которую менеджер ОП принял в работу в этом месяце, начисляется ставка. ' +
        'Засчитывается заявка с конкретной потребностью (товар или категория) и заполненным заказом; отклонённая как пустая — нет, ' +
        'спорную разбирает ИИ-РОП. Одна заявка на клиента за период дозвона.',
    kind: 'variable',
    group: 'flat',
    requiredMetrics: ['dev_handoffs'],
    paramSchema: z.object({ rate: z.number().nonnegative() }),
    compute(m, p) {
        const list = m.devHandoffs ?? [];
        const amount = round2(list.length * p.rate);
        return {
            amount,
            explain: `${list.length} принятых заявок × ${rub(p.rate)} = ${rub(amount)}`,
            tariff: [{ label: 'За заявку, принятую менеджером ОП в работу', value: rub(p.rate), active: list.length > 0 }],
            orders: list.map((h) => ({ id: h.orderId, number: h.number, clientName: h.clientName, note: 'заявка принята в работу', amount: p.rate })),
            dataFill: fullFill(list.length),
        };
    },
};

const devHandoffSaleBonus: BonusBlock<{ rate: number }> = {
    code: 'dev_handoff_sale_bonus',
    name: 'Премия за продажу по переданной заявке',
    methodology:
        'За каждый заказ по переданной заявке, который в этом месяце передан в производство, начисляется ставка. ' +
        'Факт продажи — тот же, что у всей зарплаты: статус «передано в производство».',
    kind: 'variable',
    group: 'flat',
    requiredMetrics: ['dev_handoff_sales'],
    paramSchema: z.object({ rate: z.number().nonnegative() }),
    compute(m, p) {
        const list = m.devHandoffSales ?? [];
        const amount = round2(list.length * p.rate);
        return {
            amount,
            explain: `${list.length} продаж по переданным заявкам × ${rub(p.rate)} = ${rub(amount)}`,
            tariff: [{ label: 'За заказ по переданной заявке, переданный в производство', value: rub(p.rate), active: list.length > 0 }],
            orders: list.map((o) => ({ id: o.orderId, number: o.number, clientName: o.clientName, note: 'передан в производство', amount: p.rate })),
            dataFill: fullFill(list.length),
        };
    },
};

export const EXTRA_BLOCKS: BonusBlock[] = [
    gradeMultiplier,
    planAttainment,
    planAccelerator,
    planCoef,
    deptPlanCoef,
    volumeBonus,
    sameDaySale,
    repeatClientBonus,
    scriptBonus,
    fastContactBonus,
    fieldsBonus,
    percentZaRaschet,
    devHandoffBonus,
    devHandoffSaleBonus,
];
