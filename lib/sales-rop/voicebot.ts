/**
 * Голосовой бот перезвона ↔ задачи «перезвонить» (решения владельца 13.12.2026).
 *
 * Сервер бота (ops/voicebot, Москва) сам ходит к нам — как воркер расшифровки:
 *   1. GET  /api/telphin/voicebot/claim  — «дай, кому звонить»: задача с нового
 *      номера, бот ещё не звонил, менеджер ещё не набирал, рабочее время.
 *      Отмечаем событием missed_bot_call — второй раз эту задачу не выдадим.
 *      Вместе с задачей отдаём тексты Ирины из настроек ИИ-РОП.
 *   2. POST /api/telphin/voicebot/result — итог: что узнал бот. Пишем событием
 *      missed_bot_result, менеджеру — сообщение. Задача остаётся менеджеру,
 *      кроме перевода: соединил и менеджер взял трубку — задача закрыта разговором.
 *
 * Своих таблиц нет — события в журнале «Моего дня», как у задач пропущенных.
 * Нагрузка: бот спрашивает раз в 20 с и только в рабочее время (≈3 запроса в минуту).
 */
import { supabase } from '@/utils/supabase';
import { sendNotification } from '@/lib/notify/send';
import {
    EV_BOT_CALL,
    EV_BOT_RESULT,
    addEvent,
    closeTask,
    evaluateStored,
    loadBotCalls,
    loadMissedSettings,
    loadStoredTasks,
} from '@/lib/sales-rop/missed-calls';
import { formatPhone, isWorkTime } from '@/lib/sales-rop/missed-calls-rules';
import { moscowShift, moscowShiftByRegion } from '@/lib/own-crm/phone-timezone';
import { isWorkingDay, loadWorkCalendar } from '@/lib/sales-rop/workdays';
import { DEFAULT_NOW_SETTINGS } from '@/lib/sales-rop/now-rules';
import {
    botOutcomeText,
    botSummary,
    dialNumber,
    pickBotTask,
    type BotFacts,
    type BotOutcome,
} from '@/lib/sales-rop/voicebot-rules';

export type VoicebotSettings = {
    enabled: boolean;
    maxAgeMinutes: number;
    greeting: string;
    prompt: string;
};

export async function loadVoicebotSettings(): Promise<VoicebotSettings> {
    const { data } = await supabase.from('sales_rop_settings').select('key, value').like('key', 'voicebot_%');
    const map = new Map(((data ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '')]));
    const age = Number(map.get('voicebot_max_age_minutes'));
    return {
        enabled: map.get('voicebot_enabled') === 'true',
        maxAgeMinutes: Number.isFinite(age) && age > 0 ? age : 120,
        greeting: (map.get('voicebot_greeting') ?? '').trim(),
        prompt: (map.get('voicebot_prompt') ?? '').trim(),
    };
}

/** Рабочие часы клиента — те же, что в «Моём дне» (now_client_from / now_client_to). */
async function loadClientHours(): Promise<{ from: number; to: number }> {
    const { data } = await supabase.from('sales_rop_settings').select('key, value').in('key', ['now_client_from', 'now_client_to']);
    const map = new Map(((data ?? []) as any[]).map((r) => [String(r.key), Number(r.value)]));
    const from = map.get('now_client_from');
    const to = map.get('now_client_to');
    return {
        from: Number.isFinite(from) ? (from as number) : DEFAULT_NOW_SETTINGS.clientFrom,
        to: Number.isFinite(to) ? (to as number) : DEFAULT_NOW_SETTINGS.clientTo,
    };
}

export type BotClaim =
    | { task: null; reason: string }
    | {
          task: { id: number; dial: string; phone: string; orderNumber: string | null; extension: string | null };
          texts: { greeting: string; prompt: string };
      };

/** Выдать боту одну задачу (или объяснить, почему нечего). */
export async function claimBotCall(now = new Date()): Promise<BotClaim> {
    const vb = await loadVoicebotSettings();
    if (!vb.enabled) return { task: null, reason: 'помощник выключен в настройках' };
    const s = await loadMissedSettings();
    if (!s.enabled) return { task: null, reason: 'задачи пропущенных выключены' };
    if (!isWorkTime(now, s.hours)) return { task: null, reason: 'нерабочее время' };
    const mskDate = new Date(now.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
    if (!isWorkingDay(mskDate, await loadWorkCalendar())) return { task: null, reason: 'нерабочий день' };

    // Свежие задачи. Нерабочие часы в давность не входят: пропущенные с вечера
    // пятницы утром понедельника ещё свежие — поэтому смотрим на 4 дня назад.
    const since = new Date(now.getTime() - 4 * 864e5).toISOString();
    const stored = (await loadStoredTasks({ since })).filter((t) => t.state === 'open' && t.orderCreated && !t.clientKnown);
    if (!stored.length) return { task: null, reason: 'нет новых номеров' };

    const { tasks } = await evaluateStored(stored, s, now, false);
    // Часовой пояс клиента: по коду городского номера, мобильный — по региону доставки заказа.
    const shiftByPhone = new Map(tasks.map((t) => [t.id, moscowShift(t.phone)]));
    const needRegion = tasks.filter((t) => shiftByPhone.get(t.id) === null && t.orderId).map((t) => Number(t.orderId));
    const regionByOrder = new Map<number, string | null>();
    if (needRegion.length) {
        const { data: rows } = await supabase
            .from('orders')
            .select('id, region:raw_payload->delivery->address->>region')
            .in('id', needRegion);
        for (const r of (rows ?? []) as any[]) regionByOrder.set(Number(r.id), r.region ?? null);
    }
    const pick = pickBotTask(
        tasks.map((t) => ({
            ...t,
            botCalled: Boolean(t.bot),
            clientShift: shiftByPhone.get(t.id) ?? (t.orderId ? moscowShiftByRegion(regionByOrder.get(Number(t.orderId))) : null),
        })),
        now,
        { graceSeconds: s.graceSeconds, maxAgeMinutes: vb.maxAgeMinutes, clientHours: await loadClientHours(), officeHours: s.hours },
    );
    if (!pick) return { task: null, reason: 'некому звонить' };
    const dial = dialNumber(pick.phone);
    if (!dial) return { task: null, reason: 'номер не набрать' };

    // Повторная проверка прямо перед отметкой: второй запрос не должен взять ту же задачу.
    if ((await loadBotCalls([pick.id])).has(pick.id)) return { task: null, reason: 'задачу уже взяли' };
    await addEvent(EV_BOT_CALL, pick.managerId, now.toISOString(), pick.orderId, {
        task_id: pick.id,
        phone_key: pick.phone.replace(/\D/g, '').slice(-10),
        phone: pick.phone,
        claimed_at: now.toISOString(),
    });
    // Добавочный менеджера заявки — на него бот переводит клиента.
    const { data: ext } = pick.managerId
        ? await supabase.from('manager_by_extension').select('extension').eq('manager_id', pick.managerId).limit(1).maybeSingle()
        : { data: null };
    return {
        task: { id: pick.id, dial, phone: pick.phone, orderNumber: pick.orderNumber, extension: (ext as any)?.extension ?? null },
        texts: { greeting: vb.greeting, prompt: vb.prompt },
    };
}

export type BotResultInput = {
    taskId: number;
    outcome: BotOutcome;
    seconds: number;
    facts: BotFacts;
    dialog: Array<{ who: string; text?: string; t?: number }>;
    endedAt?: string;
};

/** Итог звонка бота: событие в журнал и сообщение менеджеру. Задачу не закрывает. */
export async function saveBotResult(input: BotResultInput, now = new Date()): Promise<{ ok: boolean; reason?: string }> {
    const [task] = await loadStoredTasks({ ids: [input.taskId] });
    if (!task) return { ok: false, reason: 'задачи нет' };
    const bot = (await loadBotCalls([task.id])).get(task.id);
    if (!bot) return { ok: false, reason: 'бот эту задачу не брал' };
    if (bot.outcome) return { ok: true, reason: 'итог уже записан' };

    const endedAt = input.endedAt ?? now.toISOString();
    // Только слова сторон: служебные замеры бота в журнал не тащим.
    const dialog = input.dialog
        .filter((d) => (d.who === 'bot' || d.who === 'client') && d.text)
        .slice(0, 40)
        .map((d) => ({ who: d.who, text: String(d.text).slice(0, 500), t: d.t ?? null }));
    await addEvent(EV_BOT_RESULT, task.managerId, endedAt, task.orderId, {
        task_id: task.id,
        phone_key: task.phoneKey,
        outcome: input.outcome,
        seconds: input.seconds,
        facts: input.facts ?? {},
        dialog,
        ended_at: endedAt,
    });

    // Соединил и менеджер взял трубку — это и есть разговор менеджера: задача закрыта.
    if (input.outcome === 'transferred') {
        await closeTask(task, 'talked', 'голосовой помощник соединил с менеджером', endedAt);
    }

    const summary = botSummary({ ...bot, endedAt, outcome: input.outcome, facts: input.facts ?? {}, seconds: input.seconds });
    if (task.managerId && !['no_answer', 'failed', 'transferred'].includes(input.outcome)) {
        const order = task.orderNumber ? ` (заявка №${task.orderNumber})` : '';
        try {
            await sendNotification('sales.missed_call_dm', `🤖 ${formatPhone(task.phone)}${order}\n${summary}\nЗадача «перезвонить» — у вас в «Моём дне».`, {
                managerId: task.managerId,
                fallbackToGroup: true,
            });
        } catch (e: any) {
            console.warn('[voicebot] сообщение менеджеру не ушло:', e?.message);
        }
    }
    return { ok: true };
}

/** День Ирины для «Дня отдела»: кому звонила сегодня и чем кончилось. */
export type VoicebotDay = {
    enabled: boolean;
    calls: number;
    transferred: number;
    notClient: number;
    noAnswer: number;
    list: Array<{
        at: string;
        phone: string;
        orderId: number | null;
        orderNumber: string | null;
        manager: string | null;
        result: string;
        summary: string | null;
    }>;
};

export async function loadVoicebotDay(now = new Date()): Promise<VoicebotDay> {
    const date = new Date(now.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
    const [vb, { data }] = await Promise.all([
        loadVoicebotSettings(),
        supabase
            .from('sales_rop_now_event')
            .select('kind, manager_id, order_id, payload, created_at')
            .in('kind', [EV_BOT_CALL, EV_BOT_RESULT])
            .eq('plan_date', date)
            .order('created_at', { ascending: true }),
    ]);
    const rows = (data ?? []) as any[];
    const results = new Map<string, any>();
    for (const r of rows) if (r.kind === EV_BOT_RESULT) results.set(String(r.payload?.task_id), r.payload ?? {});
    const calls = rows.filter((r) => r.kind === EV_BOT_CALL);

    const orderIds = Array.from(new Set(calls.map((c) => Number(c.order_id)).filter((x) => x > 0)));
    const managerIds = Array.from(new Set(calls.map((c) => Number(c.manager_id)).filter((x) => x > 0)));
    const [{ data: orders }, { data: managers }] = await Promise.all([
        orderIds.length ? supabase.from('orders').select('id, number').in('id', orderIds) : Promise.resolve({ data: [] as any[] }),
        managerIds.length ? supabase.from('managers').select('id, first_name, last_name').in('id', managerIds) : Promise.resolve({ data: [] as any[] }),
    ]);
    const numberBy = new Map(((orders ?? []) as any[]).map((o) => [Number(o.id), o.number ? String(o.number) : null]));
    const nameBy = new Map(((managers ?? []) as any[]).map((m) => [Number(m.id), [m.last_name, m.first_name].filter(Boolean).join(' ') || null]));

    const list = calls.map((c) => {
        const res = results.get(String(c.payload?.task_id));
        const outcome = (res?.outcome ?? null) as BotOutcome | null;
        const facts = (res?.facts ?? {}) as BotFacts;
        return {
            at: String(c.payload?.claimed_at ?? c.created_at),
            phone: formatPhone(String(c.payload?.phone ?? '')),
            orderId: c.order_id == null ? null : Number(c.order_id),
            orderNumber: c.order_id == null ? null : numberBy.get(Number(c.order_id)) ?? null,
            manager: nameBy.get(Number(c.manager_id)) ?? null,
            result: botOutcomeText(outcome, facts),
            summary: facts.kind === 'client' || !facts.kind ? facts.summary || facts.product || null : null,
            _outcome: outcome,
            _facts: facts,
        };
    });
    return {
        enabled: vb.enabled,
        calls: list.filter((x) => x._outcome && x._outcome !== 'no_answer' && x._outcome !== 'failed').length,
        transferred: list.filter((x) => x._outcome === 'transferred').length,
        notClient: list.filter((x) => x._facts.kind === 'spam' || x._facts.kind === 'wrong').length,
        noAnswer: list.filter((x) => x._outcome === 'no_answer' || x._outcome === 'failed').length,
        list: list.reverse().map(({ _outcome, _facts, ...rest }) => rest),
    };
}
