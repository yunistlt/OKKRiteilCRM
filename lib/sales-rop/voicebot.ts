/**
 * Голосовой бот перезвона ↔ задачи «перезвонить» (решения владельца 13.12.2026).
 *
 * Сервер бота (ops/voicebot, Москва) сам ходит к нам — как воркер расшифровки:
 *   1. GET  /api/telphin/voicebot/claim  — «дай, кому звонить»: задача с нового
 *      номера, бот ещё не звонил, менеджер ещё не набирал, рабочее время.
 *      Отмечаем событием missed_bot_call — второй раз эту задачу не выдадим.
 *      Вместе с задачей отдаём тексты Василисы из настроек ИИ-РОП.
 *   2. POST /api/telphin/voicebot/result — итог: что узнал бот. Пишем событием
 *      missed_bot_result, менеджеру — сообщение. Задача остаётся менеджеру,
 *      кроме перевода: соединил и менеджер с клиентом поговорили — задача закрыта.
 *
 * Своих таблиц нет — события в журнале «Моего дня», как у задач пропущенных.
 * Нагрузка: бот спрашивает раз в 20 с и только в рабочее время (≈3 запроса в минуту).
 */
import { loadBotOutgoing, pickBotRecording, type BotCallWindow } from '@/lib/sales-rop/voicebot-recordings';
import { AiAgent, getUsdToRub, recordAiVoice } from '@/lib/ai-usage';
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
    markPhoneSpam,
} from '@/lib/sales-rop/missed-calls';
import { formatPhone, isWorkTime } from '@/lib/sales-rop/missed-calls-rules';
import { moscowShift, moscowShiftByRegion } from '@/lib/own-crm/phone-timezone';
import { isWorkingDay, loadWorkCalendar } from '@/lib/sales-rop/workdays';
import { DEFAULT_NOW_SETTINGS } from '@/lib/sales-rop/now-rules';
import { busyExtensions } from '@/lib/telphin';
import { assignManagerForNewOrder } from '@/lib/own-crm/assign-manager';
import { editOrder } from '@/lib/own-crm/edit-order';
import { createCallLead } from '@/lib/retailcrm/leads';
import { EV_DEV_CALL, EV_DEV_RESULT, type DevCardData } from '@/lib/sales-rop/voicebot-dev-rules';
import { EV_DELEGATE_CALL, EV_DELEGATE_REDIAL, EV_DELEGATE_RESULT } from '@/lib/sales-rop/delegate-rules';
import {
    isBotTask,
    staffText,
    type ServiceKind,
    type StaffMember,
    type TransferRoute,
    botOutcomeText,
    botSummary,
    dialNumber,
    pickBotTask,
    type BotFacts,
    type BotOutcome,
} from '@/lib/sales-rop/voicebot-rules';

export type VoicebotSettings = {
    enabled: boolean;
    greeting: string;
    prompt: string;
};

export async function loadVoicebotSettings(): Promise<VoicebotSettings> {
    const { data } = await supabase.from('sales_rop_settings').select('key, value').like('key', 'voicebot_%');
    const map = new Map(((data ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '')]));
    return {
        enabled: map.get('voicebot_enabled') === 'true',
        greeting: (map.get('voicebot_greeting') ?? '').trim(),
        prompt: (map.get('voicebot_prompt') ?? '').trim(),
    };
}

/** Рабочие часы клиента — те же, что в «Моём дне» (now_client_from / now_client_to). */
export async function loadClientHours(): Promise<{ from: number; to: number }> {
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
          task: {
              id: number;
              /** Звонок по заказу из «Моего дня»: сервер берёт тексты как есть, пачку своих клиентов не тратит. */
              kind?: 'order';
              dial: string;
              phone: string;
              orderNumber: string | null;
              extension: string | null;
              service: ServiceKind | null;
              /** Направления и, кроме них, каждый сотрудник своим добавочным: «117» → ["117"]. */
              transfer: Record<string, string[]>;
              /** Кого как зовут: бот говорит «Екатерина сейчас разговаривает». */
              staff: StaffMember[];
              /** Свой клиент: наш менеджер, который вёл его последний заказ, — Василиса упомянет его по имени. */
              colleague?: string | null;
              /** Свой клиент: сырьё для шпаргалки к звонку — имя контакта, что брал, год; фразы складывает сервер бота. */
              card?: DevCardData | null;
          };
          texts: BotTexts;
      };

/** Тексты звонка. `facts`, `silent` и `lead` нужны только звонку своему клиенту: у перезвона они встроены в бота. */
export type BotTexts = {
    greeting: string;
    prompt: string;
    routing: string;
    /** Инструкция разбора разговора после звонка. */
    facts?: string;
    /** Прощание, если в трубке тишина. */
    silent?: string;
    /** Начало подсказки менеджеру перед соединением. */
    lead?: string;
    /** Сценарий живого голоса; нет ключа OpenAI на сервере — говорит обычный. */
    live?: { prompt: string; opening: string; eagerness: 'low' | 'medium' | 'high' };
};

/**
 * Куда Василиса может соединить (владелец 13.12.2026):
 *   продажи — любой менеджер плана, у кого сейчас нет разговора; менеджер заказа первым;
 *   рекламация — специалист по рекламациям, сроки и отгрузка — логист (добавочные в настройках).
 * Кто свободен, бот спрашивает в момент перевода (`freeExtensions`).
 */
export async function loadTransferRoutes(orderManagerId: number | null): Promise<Record<TransferRoute, string[]>> {
    const { data: rows } = await supabase
        .from('sales_rop_settings')
        .select('key, value')
        .in('key', ['plan_manager_ids', 'voicebot_complaint_extension', 'voicebot_shipping_extension']);
    const map = new Map(((rows ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '')]));
    const planIds = String(map.get('plan_manager_ids') ?? '').split(/[\s,;]+/).map(Number).filter((x) => x > 0);
    const { data: managers } = planIds.length
        ? await supabase.from('managers').select('id, telphin_extension, active').in('id', planIds)
        : { data: [] as any[] };
    const extBy = new Map(
        ((managers ?? []) as any[])
            .filter((m) => m.active && String(m.telphin_extension ?? '').trim())
            .map((m) => [Number(m.id), String(m.telphin_extension).trim()]),
    );
    const order = orderManagerId && extBy.has(orderManagerId) ? [orderManagerId, ...planIds.filter((x) => x !== orderManagerId)] : planIds;
    const one = (k: string) => {
        const v = String(map.get(k) ?? '').trim();
        return v ? [v] : [];
    };
    return {
        sales: Array.from(new Set(order.map((id) => extBy.get(id)).filter((x): x is string => Boolean(x)))),
        complaint: one('voicebot_complaint_extension'),
        shipping: one('voicebot_shipping_extension'),
    };
}

/** Активные сотрудники с добавочным — с ними Василиса соединяет по имени. */
export async function loadStaff(): Promise<StaffMember[]> {
    const { data, error } = await supabase
        .from('managers')
        .select('first_name, last_name, telphin_extension')
        .eq('active', true)
        .not('telphin_extension', 'is', null)
        .order('id');
    if (error) console.warn('[voicebot] список сотрудников не прочитан:', error.message);
    const seen = new Set<string>();
    return ((data ?? []) as any[])
        .map((m) => ({ ext: String(m.telphin_extension).trim(), name: String(m.first_name ?? '').trim(), surname: String(m.last_name ?? '').trim() }))
        .filter((m) => /^\d{2,6}$/.test(m.ext) && m.name && !seen.has(m.ext) && seen.add(m.ext));
}

/** Направления плюс каждый сотрудник и служебный добавочный — своим номером. */
export function withStaff(routes: Record<TransferRoute, string[]>, staff: StaffMember[]): Record<string, string[]> {
    const own = [...staff.map((m) => m.ext), ...routes.complaint, ...routes.shipping];
    return { ...Object.fromEntries(own.map((ext) => [ext, [ext]])), ...routes };
}

const ANSWER_FORMAT = 'Отвечай строго JSON: {"say": "что сказать вслух", "end": false, "transfer": false, "to": ""}';

/** Дополнение к инструкции Василисы: куда соединять по этой задаче. Поле «to» в её ответе. */
export function routingText(service: ServiceKind | null, orderNumber: string | null, staff = ''): string {
    const sales = 'Нужна продукция, хочет купить или посчитать — соединяй с менеджером: transfer=true, to="sales".';
    if (!service) return [`Куда соединять. ${sales}`, staff, staff && ANSWER_FORMAT].filter(Boolean).join('\n');
    const about = service === 'complaint'
        ? `У этого человека уже есть заказ${orderNumber ? ` №${orderNumber}` : ''}, по нему идёт рекламация.`
        : `У этого человека уже есть заказ${orderNumber ? ` №${orderNumber}` : ''}, он в производстве или доставке.`;
    return [
        `Куда соединять. ${about} Сначала коротко пойми, по какому он вопросу.`,
        '- Рекламация, брак, жалоба, что-то не так с полученным товаром → «Сейчас соединю со специалистом по рекламациям, минутку.», end=true, transfer=true, to="complaint".',
        '- Сроки изготовления, готовность, дата отгрузки, доставка, документы на отгрузку → «Сейчас соединю с логистом, минутку.», end=true, transfer=true, to="shipping".',
        `- ${sales}`,
        staff,
        ANSWER_FORMAT,
    ].filter(Boolean).join('\n');
}

/** Кто из добавочных свободен прямо сейчас. Телфин не ответил — считаем свободными всех. */
export async function freeExtensions(extensions: string[]): Promise<{ free: string[]; checked: boolean }> {
    const list = extensions.map((x) => String(x).trim()).filter(Boolean);
    const busy = await busyExtensions();
    if (!busy) return { free: list, checked: false };
    return { free: list.filter((x) => !busy.has(x)), checked: true };
}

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
    // Все открытые задачи окна задач (30 дней) — давность Василисе не помеха.
    const stored = (await loadStoredTasks()).filter((t) => t.state === 'open' && isBotTask(t));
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
        { graceSeconds: s.graceSeconds, clientHours: await loadClientHours() },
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
    const [routes, staff] = await Promise.all([loadTransferRoutes(pick.managerId), loadStaff()]);
    return {
        task: {
            id: pick.id,
            dial,
            phone: pick.phone,
            orderNumber: pick.orderNumber,
            // Старое поле — первый добавочный продаж; сервер бота до 14.12 знал только его.
            extension: routes.sales[0] ?? null,
            service: pick.service ?? null,
            transfer: withStaff(routes, staff),
            staff,
        },
        texts: { greeting: vb.greeting, prompt: vb.prompt, routing: routingText(pick.service ?? null, pick.orderNumber, staffText(staff, routes.complaint[0] ?? null)) },
    };
}

export type BotResultInput = {
    taskId: number;
    outcome: BotOutcome;
    seconds: number;
    facts: BotFacts;
    dialog: Array<{ who: string; text?: string; t?: number }>;
    /** Живой голос GPT: модель и секунды по счётчику OpenAI. */
    gpt?: { model: string; seconds: number };
    endedAt?: string;
    /** Добавочный, с которого взяли трубку при соединении. */
    answeredBy?: string;
    /** Входящий: с каким специалистом Василиса соединяла (логист / рекламации). */
    service?: ServiceKind;
    /** Входящий: добавочный человека, которого клиент просил последним. */
    asked?: string;
};

/** Поля стоимости GPT для события итога; звонок обычным голосом — пусто. */
export async function gptCost(gpt: BotResultInput['gpt'], purpose: string): Promise<Record<string, unknown>> {
    if (!gpt) return {};
    const costUsd = await recordAiVoice({ agentId: AiAgent.VASILISA, model: gpt.model, seconds: gpt.seconds, purpose });
    return { gpt_model: gpt.model, gpt_seconds: gpt.seconds, gpt_cost_usd: costUsd };
}

/** Итог звонка бота: событие в журнал и сообщение менеджеру. Задачу не закрывает. */
export async function saveBotResult(input: BotResultInput, now = new Date()): Promise<{ ok: boolean; reason?: string }> {
    // Рекламация / производство loadStoredTasks отмечает по текущему статусу заказа.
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
        ...(await gptCost(input.gpt, 'missed_call_voice')),
        facts: input.facts ?? {},
        dialog,
        ended_at: endedAt,
    });

    // Заявка с нового номера — не тому, на чей добавочный шёл звонок (Андрей
    // 13.12.2026: «так всё свалили на Женю»):
    //   соединила — тому, кто взял трубку;
    //   не дозвонилась / не соединила — поровну по нагрузке.
    // Реклама и ошибка номером — не клиент; свои клиенты и рекламации — без передачи.
    let managerId = task.managerId;
    const kind = input.facts?.kind;
    const newNumber = !task.clientKnown && !task.service;
    const newLead = newNumber && Boolean(task.orderId);
    const move = async (pick: () => Promise<{ managerId: number; reason: string } | null>) => {
        try {
            const to = await pick();
            if (to) managerId = await moveNewLead(task, to.managerId, to.reason);
        } catch (e: any) {
            console.warn('[voicebot] заявку не передали:', e?.message);
        }
    };
    // Новый номер без заказа (с 13.12.2026): задача — так же, как заявка выше;
    // заказ заводим, только когда это заявка: соединила с менеджером или клиенту
    // нужна продукция. Реклама, ошибка номером, отказ, недозвон — без заказа.
    const noOrder = newNumber && !task.orderId;
    let orderNumber = task.orderNumber;
    if (noOrder && input.outcome === 'transferred' && input.answeredBy) {
        await move(() => leadOwner(input.answeredBy as string));
    } else if (noOrder && input.outcome !== 'transferred' && kind !== 'spam' && kind !== 'wrong') {
        await move(async () => {
            const a = await assignManagerForNewOrder({});
            return { managerId: a.managerId, reason: `Василиса не соединила — по правилу распределения: ${a.reason}` };
        });
    }
    // Попросил по имени логиста или другого не-продавца — это не заявка, пока сам не сказал, что нужна продукция.
    const soldTo = input.outcome === 'transferred' && (!input.answeredBy || (await isSalesExtension(input.answeredBy)));
    if (noOrder && kind !== 'spam' && kind !== 'wrong' && (soldTo || kind === 'client')) {
        try {
            orderNumber = await openLead(task, managerId, input.facts ?? {});
        } catch (e: any) {
            console.warn('[voicebot] заказ по звонку не завёлся:', e?.message);
        }
    }
    // Новый номер без заказа, а это реклама — задачу закрывает сама, менеджеру не пишем.
    // Реклама — номер помечается спамом: следующий пропущенный с него задачу
    // не ставит и Василиса не звонит снова (владелец 14.12.2026).
    if (kind === 'spam' && newNumber) {
        try {
            await markPhoneSpam({ key: task.phoneKey, phone: task.phone, source: 'voicebot', reason: `Василиса: ${input.facts?.summary || 'реклама, не клиент'}`, orderId: task.orderId, taskId: task.id });
        } catch (e: any) {
            console.warn('[voicebot] номер не помечен:', e?.message);
        }
    }
    if (noOrder && kind === 'spam') {
        await closeTask(task, 'talked', 'Василиса: реклама — не клиент', endedAt);
        return { ok: true };
    }
    // Заказ-заготовка по новому номеру (до 13.12.2026), а это реклама —
    // Василиса сама ставит «Спам» (владелец 13.12.2026). Задача закрывается.
    if (newLead && kind === 'spam' && task.orderId) {
        try {
            const res = await editOrder(Number(task.orderId), { statusCode: SPAM_STATUS, actorBot: 'voicebot' });
            if (!res.ok) throw new Error(res.reason);
            await closeTask(task, 'talked', 'Василиса: реклама — заказ в «Спам»', endedAt);
        } catch (e: any) {
            console.warn('[voicebot] спам не закрыт:', e?.message);
        }
        return { ok: true };
    }
    if (newLead && input.outcome === 'transferred' && input.answeredBy) {
        await move(() => leadOwner(input.answeredBy as string));
    } else if (newLead && input.outcome !== 'transferred' && kind !== 'spam' && kind !== 'wrong') {
        await move(async () => {
            const a = await assignManagerForNewOrder({});
            return { managerId: a.managerId, reason: `Василиса не соединила — по правилу распределения: ${a.reason}` };
        });
    }

    // Соединила — задачу здесь не закрываем: менеджер только снял трубку. Закроет
    // evaluateStored, когда придёт звонок и видно, что поговорили (transferTalk);
    // оборвалось сразу — задача «перезвонить» останется у менеджера.

    const summary = botSummary({ ...bot, endedAt, outcome: input.outcome, facts: input.facts ?? {}, seconds: input.seconds });
    // Пока звонила Василиса, менеджер о задаче не знал — сообщаем при любом исходе, кроме соединения.
    // Рекламация / производство — продажам не пишем (владелец 13.12.2026: «никуда»).
    if (managerId && input.outcome !== 'transferred' && !task.service) {
        const order = orderNumber ? ` (заявка №${orderNumber})` : '';
        try {
            await sendNotification('sales.missed_call_dm', `🤖 ${formatPhone(task.phone)}${order}\n${summary}\nЗадача «перезвонить» — у вас в «Моём дне».`, {
                managerId,
                fallbackToGroup: true,
            });
        } catch (e: any) {
            console.warn('[voicebot] сообщение менеджеру не ушло:', e?.message);
        }
    }
    return { ok: true };
}

/**
 * Заказ по звонку Василисы: заявка подтверждена разговором. Заводится на
 * менеджера задачи и привязывается к ней.
 */
async function openLead(
    task: { id: number; phone: string; firstMissedAt: string },
    managerId: number | null,
    facts: BotFacts,
): Promise<string> {
    const summary = [facts.product && `Нужно: ${facts.product}`, facts.details, facts.callback && `Перезвонить: ${facts.callback}`, facts.summary]
        .filter(Boolean)
        .join('. ') || 'Василиса выяснила, что нужна наша продукция.';
    const lead = await createCallLead({
        phone: task.phone,
        managerId,
        callStartedAt: task.firstMissedAt,
        summary: `Пропущенный звонок, перезвонила Василиса. ${summary}`,
        clientName: facts.name ?? null,
        company: facts.company ?? null,
    });
    const { data: row } = await supabase.from('sales_rop_now_event').select('payload').eq('id', task.id).maybeSingle();
    const payload = { ...((row as any)?.payload ?? {}), order_number: lead.number, order_created: true };
    await supabase.from('sales_rop_now_event').update({ order_id: lead.id, payload }).eq('id', task.id);
    return lead.number;
}

/** Статус «Спам» — заявка не от клиента. */
const SPAM_STATUS = 'spam-zayavka';

/** Активный менеджер с этим добавочным Телфина. */
export async function managerByExtension(ext: string): Promise<{ managerId: number; reason: string } | null> {
    const { data } = await supabase.from('managers').select('id, active').eq('telphin_extension', ext).eq('active', true).limit(1).maybeSingle();
    return data ? { managerId: Number((data as any).id), reason: `Василиса соединила — трубку взял добавочный ${ext}` } : null;
}

/** Добавочный менеджера, который ведёт заявки (план отдела продаж). */
export async function isSalesExtension(ext: string): Promise<boolean> {
    return (await loadTransferRoutes(null)).sales.includes(ext);
}

/** Кому отдать заявку: взявшему трубку, если он продаёт. Логист и другие заявок не ведут — остаётся менеджер задачи. */
export async function leadOwner(ext: string): Promise<{ managerId: number; reason: string } | null> {
    return (await isSalesExtension(ext)) ? managerByExtension(ext) : null;
}

/**
 * Передать заявку с нового номера и задачу по ней другому менеджеру. Заказ —
 * через editOrder (в истории «Система»), задача — сменой менеджера у события.
 */
async function moveNewLead(task: { id: number; managerId: number | null; orderId: number | null }, to: number, reason: string): Promise<number | null> {
    if (!to || to === task.managerId) return task.managerId;
    if (task.orderId) {
        const res = await editOrder(Number(task.orderId), { managerId: to, actorBot: 'voicebot' });
        if (!res.ok) throw new Error(res.reason);
    }
    const { data: row } = await supabase.from('sales_rop_now_event').select('payload').eq('id', task.id).maybeSingle();
    const payload = { ...((row as any)?.payload ?? {}), reason };
    await supabase.from('sales_rop_now_event').update({ manager_id: to, payload }).eq('id', task.id);
    return to;
}

/** День Василисы для «Дня отдела»: кому звонила сегодня и чем кончилось. */
export type VoicebotDay = {
    enabled: boolean;
    calls: number;
    transferred: number;
    notClient: number;
    noAnswer: number;
    /** Голос GPT за день, ₽ по курсу из «Расходов на ИИ». null — сегодня GPT не говорил. */
    gptRub: number | null;
    list: Array<{
        at: string;
        phone: string;
        /** Свой клиент, которому Василиса звонила сама; null — перезвон по пропущенному. */
        client: string | null;
        orderId: number | null;
        orderNumber: string | null;
        manager: string | null;
        result: string;
        summary: string | null;
        /** Голос GPT: секунды и ₽; null — обычный голос. rub null — цена не посчиталась. */
        gpt: { seconds: number; rub: number | null } | null;
        /** Запись разговора; null — записи нет (не соединилось). */
        recordingUrl: string | null;
    }>;
};

export async function loadVoicebotDay(now = new Date()): Promise<VoicebotDay> {
    const date = new Date(now.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
    const [vb, usdToRub, { data }] = await Promise.all([
        loadVoicebotSettings(),
        getUsdToRub(),
        supabase
            .from('sales_rop_now_event')
            .select('id, kind, manager_id, order_id, payload, created_at')
            .in('kind', [EV_BOT_CALL, EV_BOT_RESULT, EV_DEV_CALL, EV_DEV_RESULT, EV_DELEGATE_CALL, EV_DELEGATE_REDIAL, EV_DELEGATE_RESULT])
            .eq('plan_date', date)
            .order('created_at', { ascending: true }),
    ]);
    const rows = (data ?? []) as any[];
    const results = new Map<string, any>();
    for (const r of rows) if (r.kind === EV_BOT_RESULT || r.kind === EV_DEV_RESULT || r.kind === EV_DELEGATE_REDIAL || (r.kind === EV_DELEGATE_RESULT && r.payload?.task_id)) results.set(String(r.payload?.task_id), r.payload ?? {});
    const calls = rows.filter((r) => r.kind === EV_BOT_CALL || r.kind === EV_DEV_CALL || r.kind === EV_DELEGATE_CALL);

    const orderIds = Array.from(new Set(calls.map((c) => Number(c.order_id)).filter((x) => x > 0)));
    const managerIds = Array.from(new Set(calls.map((c) => Number(c.manager_id)).filter((x) => x > 0)));
    const resultOf = (c: any) => results.get(String(c.kind !== EV_BOT_CALL ? c.id : c.payload?.task_id));
    const windowOf = (c: any): BotCallWindow => ({
        phone: String(c.payload?.phone ?? ''),
        claimedAt: String(c.payload?.claimed_at ?? c.created_at),
        endedAt: resultOf(c)?.ended_at ?? null,
    });
    const [{ data: orders }, { data: managers }, outgoing] = await Promise.all([
        orderIds.length ? supabase.from('orders').select('id, number').in('id', orderIds) : Promise.resolve({ data: [] as any[] }),
        managerIds.length ? supabase.from('managers').select('id, first_name, last_name').in('id', managerIds) : Promise.resolve({ data: [] as any[] }),
        loadBotOutgoing(calls.map(windowOf)),
    ]);
    const numberBy = new Map(((orders ?? []) as any[]).map((o) => [Number(o.id), o.number ? String(o.number) : null]));
    const nameBy = new Map(((managers ?? []) as any[]).map((m) => [Number(m.id), [m.last_name, m.first_name].filter(Boolean).join(' ') || null]));

    const list = calls.map((c) => {
        const own = c.kind !== EV_BOT_CALL;
        // У звонка своему клиенту и по заказу из «Моего дня» задача — само событие звонка.
        const res = resultOf(c);
        const outcome = (res?.outcome ?? null) as BotOutcome | null;
        const facts = (res?.facts ?? {}) as BotFacts;
        return {
            at: String(c.payload?.claimed_at ?? c.created_at),
            phone: formatPhone(String(c.payload?.phone ?? '')),
            client: own ? String(c.payload?.client_name ?? c.payload?.client ?? '') || 'свой клиент' : null,
            orderId: c.order_id == null ? null : Number(c.order_id),
            orderNumber: c.order_id == null ? null : numberBy.get(Number(c.order_id)) ?? null,
            manager: nameBy.get(Number(c.manager_id)) ?? null,
            result: own && facts.stop ? 'просил больше не звонить' : botOutcomeText(outcome, facts),
            summary: facts.kind === 'client' || !facts.kind ? facts.summary || facts.product || null : null,
            gpt: res?.gpt_seconds == null ? null : { seconds: Number(res.gpt_seconds), rub: res.gpt_cost_usd == null ? null : Number(res.gpt_cost_usd) * usdToRub },
            recordingUrl: pickBotRecording(windowOf(c), outgoing),
            _outcome: outcome,
            _facts: facts,
        };
    });
    const priced = list.filter((x) => x.gpt?.rub != null);
    return {
        enabled: vb.enabled,
        calls: list.filter((x) => x._outcome && x._outcome !== 'no_answer' && x._outcome !== 'failed').length,
        transferred: list.filter((x) => x._outcome === 'transferred').length,
        notClient: list.filter((x) => x._facts.kind === 'spam' || x._facts.kind === 'wrong').length,
        noAnswer: list.filter((x) => x._outcome === 'no_answer' || x._outcome === 'failed').length,
        gptRub: priced.length ? priced.reduce((s, x) => s + (x.gpt?.rub ?? 0), 0) : null,
        list: list.reverse().map(({ _outcome, _facts, ...rest }) => rest),
    };
}
