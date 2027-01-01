/**
 * Декабрь 2026, менеджер по развитию клиентов (139) — решение владельца 30.12.2026:
 * платим за отработанные часы и только за заявки с реальной потребностью.
 *
 *   npx tsx scripts/client-dev-december-2026.ts            — показать, ничего не писать
 *   npx tsx scripts/client-dev-december-2026.ts --write    — внести
 *   … --days=4.10 --note="…"                                — если добавилось 31.12
 *
 * Повторный запуск безопасен: уже отклонённые заявки пропускаются, табель
 * перезаписывает одну и ту же запись.
 */
import { config } from 'dotenv';

config({ path: process.env.ENV_FILE || '.env.local' });

const MANAGER = 139;
const WORK_DATE = '2026-12-14';
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const DAYS = Number(arg('days') ?? 3.72);
const NOTE = arg('note')
    ?? '29 ч 44 мин / 8. По дням: 15.12 — 3:31, 16.12 — 3:47, 17.12 — 3:59, 18.12 — 5:28, 21.12 — 3:57, 23.12 — 3:06, 24.12 — 1:06, 25.12 — 2:43, 29.12 — 2:07';

/** Заявка 901050 (верстак 120×80) — реальная потребность, её не трогаем. */
const NOT_A_REQUEST: Record<number, string> = {
    900001033: 'Проект школы, ясность в феврале 2027 — задача на звонок',
    900001034: 'Денег нет, может быть, в мае 2027 — задача на звонок',
    900001049: 'Обновление автопарка под вопросом — задача на звонок в феврале 2027',
    900001065: 'Потребностей особо нет, по полкам уточнит сам — задача на звонок',
    900001115: 'Участвуют в тендерах, сейчас ничего нет — задача на звонок',
    900001117: 'Заявок нет — задача на звонок в январе 2027',
    900001183: 'Сейчас ничего не нужно — задача на звонок 15.01.2027',
};

async function main() {
    const write = process.argv.includes('--write');
    if (!(DAYS > 0 && DAYS <= 23)) throw new Error('Неверное число дней');
    const { supabase } = await import('../utils/supabase');
    const { loadHandoffs, HANDOFF_FIELD } = await import('../lib/own-crm/dev-handoff');
    const { insertOwnHistory } = await import('../lib/own-crm/history-write');

    const { data: period } = await supabase.from('salary_period').select('status').eq('year', 2026).eq('month', 12).maybeSingle();
    if ((period as any)?.status !== 'open') throw new Error('Декабрь закрыт — не трогаю');

    const { data: duty, error: dutyError } = await supabase
        .from('salary_duty').select('id, work_date, shifts, note')
        .eq('manager_id', MANAGER).eq('kind', 'worked_day')
        .gte('work_date', '2026-12-01').lt('work_date', '2027-01-01');
    if (dutyError) throw dutyError;
    const others = ((duty ?? []) as any[]).filter((d) => String(d.work_date).slice(0, 10) !== WORK_DATE);
    if (others.length) throw new Error(`В табеле есть другие записи, разберите руками: ${JSON.stringify(others)}`);
    console.log(`Табель: ${(duty?.[0] as any)?.shifts ?? 'нет'} → ${DAYS} дн. (${NOTE})`);

    const handoffs = await loadHandoffs(Object.keys(NOT_A_REQUEST).map(Number));
    for (const [key, why] of Object.entries(NOT_A_REQUEST)) {
        const id = Number(key);
        const h = handoffs.get(id);
        if (!h || h.wokenBy !== MANAGER) throw new Error(`Заказ ${id}: передача не найдена`);
        if (h.state !== 'accepted') {
            console.log(`№${h.orderNumber}: уже «${h.state}», пропускаю`);
            continue;
        }
        console.log(`№${h.orderNumber}: принята → отклонена. ${why}`);
        if (!write) continue;
        await insertOwnHistory(
            id,
            [{
                field: HANDOFF_FIELD,
                oldValue: JSON.stringify({ code: 'accepted', name: 'Принята в работу' }),
                newValue: JSON.stringify({ code: 'rejected', name: `Отклонена: ${why}`, reason: why }),
            }],
            null, null, 'Решение владельца 30.12.2026',
        );
    }

    if (write) {
        const { error } = await supabase.from('salary_duty').upsert(
            { manager_id: MANAGER, work_date: WORK_DATE, kind: 'worked_day', shifts: DAYS, note: NOTE },
            { onConflict: 'manager_id,work_date,kind' },
        );
        if (error) throw error;
    }
    console.log(write ? 'Внесено. Открытый период пересчитается сам.' : 'Показ без записи. Внести — с ключом --write.');
}

main().then(() => process.exit(0)).catch((e) => { console.error(e.message ?? e); process.exit(1); });
