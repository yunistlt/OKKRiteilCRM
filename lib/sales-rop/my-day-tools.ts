import { supabase } from '@/utils/supabase';
import { TASK_DONE_RULE } from '@/lib/sales-rop/touch-rules';
import { loadNow, moscowDate } from '@/lib/sales-rop/now';
import { planFromNowDay } from '@/lib/sales-rop/now-plan';
import { isPlanGated, PLAN_GATED } from '@/lib/training/talk';
import { normalizeWorkMode } from '@/lib/sales-rop/work-mode';
import { classifyCall } from '@/lib/sales-rop/call-review';

// «Почему у меня двадцать, а не тридцать пять?»
//
// Цифра, которую нельзя разложить, вызывает не работу, а спор. Поэтому у Семёна
// есть инструменты, показывающие менеджеру его же день по строкам: каждый
// звонок с длительностью и отметкой, зачтён он или нет и почему; каждая задача
// из плана с отметкой, было ли по ней касание.
//
// Оба инструмента работают только по тому менеджеру, который спрашивает: чужой
// день — не его дело, и подглядывать за коллегой через бота нельзя.

const OFFSET_HOURS = 4; // Тольятти

function hhmm(v: string): string {
    return new Date(new Date(v).getTime() + OFFSET_HOURS * 3600_000).toISOString().slice(11, 16);
}

export const MY_DAY_TOOLS = [
    {
        type: 'function' as const,
        function: {
            name: 'my_calls',
            description:
                'Разбор звонков менеджера за день по строкам: во сколько, куда, сколько длился, зачтён ли как состоявшийся разговор и почему нет. Вызывай, когда спрашивают «почему у меня столько разговоров», «какие звонки не засчитали», «из чего сложилась цифра».',
            parameters: {
                type: 'object',
                properties: {
                    date: {
                        type: 'string',
                        description:
                            'Дата строго в виде ГГГГ-ММ-ДД, например 2026-08-28. Если человек назвал день словами («28 августа», «вчера», «в четверг») — переведи в эту форму сам. Без даты берётся сегодня, а сегодня может быть выходным.',
                    },
                },
            },
        },
    },
    {
        type: 'function' as const,
        function: {
            name: 'my_tasks',
            description:
                'Задачи из плана менеджера за день с отметкой, было ли по каждой касание: номер заказа, клиент, сумма, причина попадания в план. Вызывай на вопросы «что мне засчитали», «почему написали, что я не отработал», «какие заказы были в плане».',
            parameters: {
                type: 'object',
                properties: {
                    date: {
                        type: 'string',
                        description: 'Дата строго в виде ГГГГ-ММ-ДД. День, названный словами, переводи сам.',
                    },
                },
            },
        },
    },
] as const;

export const MY_DAY_TOOL_NAMES: ReadonlySet<string> = new Set<string>(MY_DAY_TOOLS.map((t) => t.function.name));

function today(): string {
    return new Date(Date.now() + OFFSET_HOURS * 3600_000).toISOString().slice(0, 10);
}

export async function executeMyDayTool(name: string, args: any, managerId: number | null): Promise<any> {
    if (!managerId) return { available: false, reason: 'Не понял, чей это день — менеджер не определён' };

    // Дата должна быть в виде ГГГГ-ММ-ДД. Мусор вместо даты молча превращался бы
    // в «сегодня», и человек получил бы ответ про другой день, не заметив этого.
    const raw = String(args?.date ?? '').trim();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : today();

    try {
        if (name === 'my_calls') {
            const { data, error } = await supabase.rpc('sales_rop_day_calls', {
                p_date: date,
                p_manager: String(managerId),
            });
            if (error) throw new Error(error.message);

            const calls = ((data ?? []) as any[]).map((r) => ({
                at: String(r.call_at),
                direction: r.direction,
                durationSec: Number(r.duration_sec ?? 0),
                phone: r.phone ?? null,
                orderNumber: r.order_number ?? null,
                orderGuessed: String(r.order_source ?? '') === 'telefon',
                orderManagerName: r.order_manager_name ?? null,
                transcript: r.transcript ?? null,
            }));

            // Причина отказа называется прямо: спор возникает там, где
            // непонятно, за что не засчитали.
            const WHY: Record<string, string> = {
                short: 'короче 15 секунд — не дозвонились',
                machine: 'автоответчик или голосовое меню, диалога не было',
                noise: 'в записи нет разговора: тишина или одно приветствие',
                no_transcript: 'записи разговора нет — подтвердить нечем',
            };

            const rows = calls.map((c) => {
                const verdict = classifyCall(c);
                return {
                    время: hhmm(c.at),
                    направление: c.direction,
                    длительность: `${c.durationSec} сек`,
                    телефон: c.phone,
                    заказ: c.orderNumber,
                    // Привязка или догадка по номеру: человек спросит «почему
                    // этот заказ», и ответ должен быть готов.
                    'заказ определён': c.orderNumber
                        ? c.orderGuessed
                            ? 'по телефону клиента, привязки нет'
                            : 'привязка разговора'
                        : null,
                    'заказ ведёт': c.orderManagerName,
                    зачтён: verdict === 'talk',
                    почему: verdict === 'talk' ? null : WHY[verdict],
                };
            });

            return {
                дата: date,
                всего_звонков: rows.length,
                зачтено_разговоров: rows.filter((r) => r.зачтён).length,
                правило:
                    'Разговором считается звонок, в расшифровке которого подтверждён диалог с клиентом. ' +
                    'Автоответчик и голосовое меню не в счёт, даже если слушали их минуту.',
                звонки: rows,
            };
        }

        if (name === 'my_tasks') {
            if (await isPlanGated(managerId)) return { дата: date, всего_задач: 0, примечание: PLAN_GATED };
            /**
             * «Работа по Моему дню» — план и отметки берём с экрана «Мой день»,
             * а не из утреннего плана ИИ-РОПа. Там отметки ставит только вечерний
             * прогон (19:00 МСК), и днём у всех стоял ноль: 14.12.2026 Семён
             * сказал Гордеевой, что она не отработала ни одной задачи, хотя
             * «Мой день» засчитал ей шесть (жалоба в чате ОП).
             */
            const { data: m } = await supabase.from('managers').select('work_mode').eq('id', managerId).maybeSingle();
            if (normalizeWorkMode((m as any)?.work_mode) === 'my_day') {
                const today = moscowDate(new Date());
                const day = await loadNow({
                    managerId,
                    preview: false,
                    peek: true,
                    now: date < today ? new Date(`${date}T23:00:00+03:00`) : undefined,
                });
                const plan = planFromNowDay(day);
                return {
                    дата: day.date,
                    откуда: 'экран «Мой день» — те же цифры, что в шапке «План дня»',
                    всего_задач: plan.total,
                    отработано: plan.done,
                    правило: day.rule,
                    задачи: plan.tasks.map((t) => ({
                        заказ: t.orderNumber,
                        клиент: t.client,
                        сумма: `${Math.round(Number(t.amount)).toLocaleString('ru-RU')} ₽`,
                        почему_в_плане: t.reason,
                        отработана: t.done,
                        чем_засчитано: t.doneBy,
                        сейчас_на_экране: t.current,
                        примечание: t.note,
                    })),
                };
            }

            const { data, error } = await supabase
                .from('sales_rop_task')
                .select('order_number, client, amount, reason_text, status_name, touched, touch_kind, checked_at')
                .eq('plan_date', date)
                .eq('manager_id', managerId)
                .order('weight', { ascending: false });
            if (error) throw new Error(error.message);

            const rows = (data ?? []) as any[];
            // Не проверено ≠ не сделано: касания сверяет вечерний прогон.
            const unchecked = rows.filter((r) => !r.checked_at).length;
            return {
                дата: date,
                всего_задач: rows.length,
                отработано: rows.filter((r) => r.touched).length,
                не_проверено: unchecked,
                примечание: unchecked
                    ? `Касания по ${unchecked} задачам ещё не сверены — сверка вечером в 19:00 МСК. Это не значит «не сделано».`
                    : null,
                правило: TASK_DONE_RULE,
                задачи: rows.map((r) => ({
                    заказ: r.order_number,
                    клиент: r.client,
                    сумма: `${Math.round(Number(r.amount)).toLocaleString('ru-RU')} ₽`,
                    почему_в_плане: r.reason_text,
                    отработана: r.checked_at ? r.touched === true : 'ещё не проверено',
                    касание: r.touch_kind ?? null,
                })),
            };
        }

        return { available: false, reason: `Неизвестный инструмент: ${name}` };
    } catch (e: any) {
        return { available: false, reason: `Не удалось поднять данные: ${e.message}` };
    }
}
