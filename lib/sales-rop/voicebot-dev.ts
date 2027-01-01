/**
 * Василиса звонит своим клиентам (владелец 15.12.2026). Правила — `voicebot-dev-rules.ts`.
 *
 *   1. Утром, до 08:00, фон готовит ей список на день (`prepareVoicebotDevDay`,
 *      крон client-dev-prepare): юрлица из разборов Анны, которых она не отдала
 *      менеджеру развития. Живые проверки те же, что у него, — SQL
 *      `sales_client_dev_ready` с признаком p_for_bot.
 *   2. Сервер бота спрашивает «кому звонить» раз в 20 с. Пропущенных нет —
 *      получает следующего клиента списка (`claimDevBotCall`).
 *   3. Итог (`saveDevBotResult`): есть потребность — заводим заявку; соединить
 *      не вышло — сообщаем менеджеру; просил не звонить — снимаем с ритма;
 *      просил написать или ждёт каталог — письмо (`vasilisa-letter.ts`).
 *
 * Своих таблиц нет: отметки — в `sales_client_insight`, звонки — в журнале
 * `sales_rop_now_event`. Нагрузка: подбор — один запрос раз в утро; выдача
 * выключена — один лёгкий запрос настроек на опрос, включена — ещё 4–6 запросов по индексам, около трёх раз в минуту.
 */
import { supabase } from '@/utils/supabase';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';
import { sendNotification } from '@/lib/notify/send';
import { moscowShift, moscowShiftByRegion } from '@/lib/own-crm/phone-timezone';
import { addClientEmail, addClientNumber, cleanEmail, cleanPhone } from '@/lib/own-crm/client-new-contact';
import { clientRelationKey, saveContactNote, todayMsk } from '@/lib/client-contact';
import { createBotDevLead } from '@/lib/retailcrm/leads';
import { NO_REPEAT_DAYS } from '@/lib/sales-rop/client-dev-plan';
import { localToday } from '@/lib/sales-rop/local-day';
import { loadWrongPhones, setWrongPhone } from '@/lib/own-crm/wrong-phone';
import { writeClientHistory } from '@/lib/own-crm/client-history';
import { addEvent, loadMissedSettings, spamMarkOf } from '@/lib/sales-rop/missed-calls';
import { formatPhone, isWorkTime } from '@/lib/sales-rop/missed-calls-rules';
import { enqueueVasilisaLetter } from '@/lib/sales-rop/vasilisa-letter';
import { letterKind } from '@/lib/sales-rop/vasilisa-letter-rules';
import { botSummary, dialNumber, staffText } from '@/lib/sales-rop/voicebot-rules';
import {
    freeExtensions,
    isSalesExtension,
    leadOwner,
    loadClientHours,
    loadStaff,
    loadTransferRoutes,
    gptCost,
    withStaff,
    type BotClaim,
    type BotResultInput,
} from '@/lib/sales-rop/voicebot';
import {
    DEV_FACTS_PROMPT,
    DEV_LEAD,
    DEV_POOL,
    DEV_SILENT,
    EV_DEV_CALL,
    EV_DEV_RESULT,
    devCardData,
    devHasDemand,
    devRoutingText,
    devTalked,
    devPhoneFailed,
    nextDevPhone,
    pickDevCall,
} from '@/lib/sales-rop/voicebot-dev-rules';
import { isWorkingDay, loadWorkCalendar } from '@/lib/sales-rop/workdays';

type DevSettings = { enabled: boolean; perDay: number; greeting: string; prompt: string };

async function loadDevSettings(): Promise<DevSettings> {
    const { data, error } = await supabase
        .from('sales_rop_settings')
        .select('key, value')
        .in('key', ['voicebot_enabled', 'voicebot_dev_enabled', 'voicebot_dev_per_day', 'voicebot_dev_greeting', 'voicebot_dev_prompt']);
    if (error) throw new Error(error.message);
    const map = new Map(((data ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '').trim()]));
    return {
        enabled: map.get('voicebot_enabled') === 'true' && map.get('voicebot_dev_enabled') === 'true',
        perDay: Math.max(0, Math.round(Number(map.get('voicebot_dev_per_day')) || 0)),
        greeting: map.get('voicebot_dev_greeting') ?? '',
        prompt: map.get('voicebot_dev_prompt') ?? '',
    };
}

/**
 * Список Василисы на день — каждый рабочий день, как у менеджера развития, даже
 * если обзвон выключен (владелец 15.12.2026). Уже готов — подбор не запускаем.
 */
export async function prepareVoicebotDevDay(opts: { today: string; touchDays: number }): Promise<{ prepared: number; already: boolean; off?: boolean }> {
    const s = await loadDevSettings();
    if (s.perDay <= 0) return { prepared: 0, already: false, off: true };
    const { data: have, error } = await supabase.from('sales_client_insight').select('client_key').eq('dev_bot_on', opts.today).limit(1);
    if (error) throw new Error(error.message);
    if (have?.length) return { prepared: 0, already: true };
    // Оборвалось по лимиту базы — крон повторит через 10 минут, данные к тому времени в памяти.
    const { data, error: rpcErr } = await supabase.rpc('sales_client_dev_bot_prepare', {
        p_day: opts.today,
        p_dev_ids: Array.from(await getClientDevManagerIds()),
        p_limit: s.perDay * DEV_POOL,
        p_norepeat_days: NO_REPEAT_DAYS,
        p_touch_days: Math.max(0, Math.round(opts.touchDays)),
    });
    if (rpcErr) throw new Error(rpcErr.message);
    return { prepared: Number(data ?? 0), already: false };
}

/** Следующий свой клиент для звонка — когда пропущенных нет. */
export async function claimDevBotCall(now = new Date()): Promise<BotClaim> {
    const s = await loadDevSettings();
    if (!s.enabled) return { task: null, reason: 'обзвон своих клиентов выключен' };
    if (!s.greeting || !s.prompt) return { task: null, reason: 'нет текста для звонка своим клиентам' };
    const missed = await loadMissedSettings();
    if (!isWorkTime(now, missed.hours)) return { task: null, reason: 'нерабочее время' };
    const mskDate = new Date(now.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
    if (!isWorkingDay(mskDate, await loadWorkCalendar())) return { task: null, reason: 'нерабочий день' };

    // Норма — разговоры, а не звонки: недозвоны в счёт не идут.
    const talks = await talksToday(now);
    if (talks >= s.perDay) return { task: null, reason: `на сегодня ${talks} разговоров — норма выполнена` };

    const { data, error } = await supabase
        .from('sales_client_insight')
        .select('client_key, dev_candidate, dev_bot_rank, dev_bot_called_at')
        .eq('dev_bot_on', localToday(now))
        .order('dev_bot_rank', { ascending: true })
        .limit(500);
    if (error) throw new Error(error.message);
    const open = ((data ?? []) as any[]).filter((r) => !r.dev_bot_called_at || now.getTime() - Date.parse(r.dev_bot_called_at) > NO_REPEAT_DAYS * 864e5);
    if (!open.length) return { task: null, reason: 'список своих клиентов пройден' };

    const { data: orders, error: ordErr } = await supabase
        .from('orders')
        .select('order_id, number, phone, manager_id, region:raw_payload->delivery->address->>region, first:raw_payload->>firstName, patronymic:raw_payload->>patronymic, email:raw_payload->>email, items:raw_payload->items')
        .in('order_id', open.map((r) => Number(r.dev_candidate?.last_order_id)).filter((x) => x > 0));
    if (ordErr) throw new Error(ordErr.message);
    const orderBy = new Map(((orders ?? []) as any[]).map((o) => [Number(o.order_id), o]));
    const list = open.map((r) => {
        const order = orderBy.get(Number(r.dev_candidate?.last_order_id)) as any;
        const phone = order?.phone ? String(order.phone) : null;
        return {
            clientKey: String(r.client_key),
            rank: Number(r.dev_bot_rank ?? 0),
            candidate: (r.dev_candidate ?? {}) as any,
            order,
            phone,
            shift: phone ? moscowShift(phone) ?? moscowShiftByRegion(order?.region) : null,
        };
    });
    const hours = await loadClientHours();
    const spam = new Set<string>();
    let pick = pickDevCall(list, now, hours, spam);
    while (pick) {
        const key = (dialNumber(pick.phone as string) as string).slice(-10);
        if (!(await spamMarkOf(key))) break;
        spam.add(key);
        pick = pickDevCall(list, now, hours, spam);
    }
    if (!pick) return { task: null, reason: 'у оставшихся клиентов нерабочее время' };

    // Карточка могла ожить после утреннего подбора: сегодня завели заказ — клиентом занят менеджер.
    const cards = ((pick.candidate.card_ids ?? []) as any[]).map(Number).filter((x) => x > 0);
    const managerId = Number(pick.candidate.client_manager_id) || null;
    const transfer = await loadTransferRoutes(managerId);
    // Звонить некому передать — ждём: иначе заинтересованный клиент услышит «менеджер занят».
    if (!(await freeExtensions(transfer.sales)).free.length) return { task: null, reason: 'все менеджеры заняты' };

    // Отметка с условием: второй запрос того же клиента не возьмёт.
    const before = new Date(now.getTime() - NO_REPEAT_DAYS * 864e5).toISOString();
    const { data: taken, error: takeErr } = await supabase
        .from('sales_client_insight')
        .update({ dev_bot_called_at: now.toISOString() })
        .eq('client_key', pick.clientKey)
        .or(`dev_bot_called_at.is.null,dev_bot_called_at.lt.${before}`)
        .select('client_key');
    if (takeErr) throw new Error(takeErr.message);
    if (!taken?.length) return { task: null, reason: 'клиента уже взяли' };
    const { data: fresh, error: freshErr } = cards.length
        ? await supabase.from('orders').select('order_id').in('customer_id', cards).gte('created_at', `${localToday(now)}T00:00:00Z`).limit(1)
        : { data: [], error: null };
    if (freshErr) throw new Error(freshErr.message);
    if (fresh?.length) return { task: null, reason: 'у клиента сегодня новый заказ — пропускаем' };

    // Номер — первый ещё не пробованный: прошлый звонок не удался — звоним по следующему из карточки.
    const phone = nextDevPhone(
        await clientPhones(cards, pick.phone),
        await failedPhones(pick.clientKey, now),
        (await Promise.all(cards.map((c) => loadWrongPhones(c)))).flat(),
    );
    if (!phone) {
        if (cards[0]) await markNoWorkingPhone(cards[0]);
        return { task: null, reason: 'у клиента не осталось рабочих номеров — отмечен в карточке' };
    }

    const staff = await loadStaff();
    const colleague = await managerName(Number(pick.order?.manager_id));
    const dial = dialNumber(phone) as string;
    const name = pick.candidate.client_name ? String(pick.candidate.client_name).replace(/\s+/g, ' ').trim() : null;
    const id = await addEvent(EV_DEV_CALL, managerId, now.toISOString(), null, {
        client_key: pick.clientKey,
        client_name: name,
        card_ids: cards,
        phone_key: dial.slice(-10),
        phone,
        claimed_at: now.toISOString(),
    });
    return {
        task: {
            id,
            dial,
            phone,
            orderNumber: null,
            extension: transfer.sales[0] ?? null,
            service: null,
            transfer: withStaff(transfer, staff),
            staff,
            colleague,
            card: devCardData(pick.candidate, pick.order),
        },
        texts: {
            greeting: s.greeting,
            prompt: s.prompt,
            routing: devRoutingText({ name, categories: (pick.candidate.own_categories ?? []).map(String), staff: staffText(staff, transfer.complaint[0] ?? null) }),
            facts: DEV_FACTS_PROMPT,
            silent: DEV_SILENT,
            lead: DEV_LEAD,
        },
    };
}

/** Итог звонка своему клиенту. null — это не наш звонок: итог разбирает перезвон по пропущенным. */
export async function saveDevBotResult(input: BotResultInput, now = new Date()): Promise<{ ok: boolean; reason?: string } | null> {
    const { data: call, error } = await supabase
        .from('sales_rop_now_event')
        .select('id, kind, manager_id, payload')
        .eq('id', input.taskId)
        .eq('kind', EV_DEV_CALL)
        .maybeSingle();
    if (error) throw new Error(error.message);
    if (!call) return null;
    const p = ((call as any).payload ?? {}) as any;
    const { data: done, error: doneErr } = await supabase
        .from('sales_rop_now_event')
        .select('id')
        .eq('kind', EV_DEV_RESULT)
        .gte('created_at', new Date(now.getTime() - 2 * 864e5).toISOString())
        .eq('payload->>task_id', String(input.taskId))
        .limit(1);
    if (doneErr) throw new Error(doneErr.message);
    if (done?.length) return { ok: true, reason: 'итог уже записан' };

    const facts = input.facts ?? {};
    const endedAt = input.endedAt ?? now.toISOString();
    const clientManager = await activeManager(Number((call as any).manager_id));
    // До записи итога: не встало в очередь — сервер бота пришлёт итог ещё раз, дважды письмо не заведётся.
    const letter = letterKind(input.outcome, facts);
    const clientId = Number(p.card_ids?.[0]);
    if (letter && clientId > 0) {
        await enqueueVasilisaLetter({
            taskId: input.taskId,
            clientId,
            clientName: p.client_name ?? null,
            managerId: clientManager,
            kind: letter,
            email: facts.email ?? null,
            phone: p.phone ?? null,
            name: facts.name ?? null,
            bought: facts.bought ?? null,
            dialog: input.dialog.filter((d) => d.text).slice(0, 60).map((d) => ({ who: d.who, text: String(d.text).slice(0, 500) })),
            calledAt: endedAt,
        });
    }
    // Продиктовали номер или почту — в карточку клиента обязательно (владелец 21.12.2026).
    // До записи итога: упадёт — сервер бота пришлёт итог ещё раз, повтор номер не задвоит.
    const saved = clientId > 0 ? await saveDictated(clientId, facts) : [];
    await addEvent(EV_DEV_RESULT, clientManager, endedAt, null, {
        task_id: input.taskId,
        ...(saved.length ? { saved_contacts: saved } : {}),
        client_key: p.client_key,
        phone_key: p.phone_key,
        outcome: input.outcome,
        seconds: input.seconds,
        ...(await gptCost(input.gpt, 'client_dev_voice')),
        facts,
        dialog: input.dialog
            .filter((d) => (d.who === 'bot' || d.who === 'client') && d.text)
            .slice(0, 40)
            .map((d) => ({ who: d.who, text: String(d.text).slice(0, 500), t: d.t ?? null })),
        ended_at: endedAt,
    });

    // Номер не сработал — следующий номер клиента, а если номеров не осталось — пометка в карточке (Андрей 22.12.2026).
    if (devPhoneFailed(input.outcome, input.dialog as any, facts)) await afterFailedPhone(p, clientId, facts, now);

    // Договорились, когда созвониться, — дата в карточку, как у менеджера (владелец 21.12.2026).
    // Заявки нет и «не звоните» не просил: иначе клиентом занимается менеджер или звонить не нужно.
    if (clientId > 0 && !facts.stop && !devHasDemand(input.outcome, facts)) await saveCallbackDate(clientId, facts, now);

    // Просил больше не звонить — снимаем с ритма: в подбор он не попадёт ни Василисе, ни менеджерам.
    if (facts.stop) {
        await muteClient((p.card_ids ?? []).map(Number), facts.stop, localToday(now));
        return { ok: true };
    }
    if (!devHasDemand(input.outcome, facts)) {
        // Обещала соединить, а не вышло: клиенту сказали «менеджер перезвонит». Потребность неясная — без заявки, но менеджер узнаёт.
        if (facts.transfer && input.outcome !== 'transferred') {
            const text = botSummary({ taskId: input.taskId, claimedAt: String(p.claimed_at), endedAt, outcome: input.outcome, facts, seconds: input.seconds });
            await tellManager(`🤖 ${p.client_name ?? 'Свой клиент'}, ${formatPhone(String(p.phone))}\n${text}\nКлиенту обещали, что менеджер перезвонит. Перезвоните.`, clientManager);
        }
        return { ok: true };
    }

    // Соединила с рекламациями, логистом или другим не-продавцом — это не продажа, заявка не нужна.
    const picked = input.outcome === 'transferred' && input.answeredBy ? await leadOwner(input.answeredBy) : null;
    if (input.outcome === 'transferred' && input.answeredBy && facts.kind !== 'client' && !(await isSalesExtension(input.answeredBy))) return { ok: true };
    const summary = [facts.product && `Нужно: ${facts.product}`, facts.details, facts.callback && `Перезвонить: ${facts.callback}`, facts.summary]
        .filter(Boolean)
        .join('. ');
    const lead = await createBotDevLead({
        phone: String(p.phone),
        managerId: picked?.managerId ?? clientManager,
        calledAt: String(p.claimed_at),
        summary,
        clientName: facts.name ?? null,
        company: p.client_name ?? facts.company ?? null,
    });
    await supabase.from('sales_rop_now_event').update({ order_id: lead.id, manager_id: lead.managerId }).eq('id', input.taskId);

    if (input.outcome !== 'transferred') {
        const text = botSummary({ taskId: input.taskId, claimedAt: String(p.claimed_at), endedAt, outcome: input.outcome, facts, seconds: input.seconds });
        await tellManager(
            `🤖 ${p.client_name ?? 'Свой клиент'}, ${formatPhone(String(p.phone))} (заявка №${lead.number})\n${text}\nПерезвоните клиенту: ему нужна наша продукция.`,
            lead.managerId,
        );
    }
    return { ok: true };
}

/** Сообщение менеджеру клиента; менеджера нет — в общую группу. Не ушло — итог звонка всё равно записан. */
async function tellManager(text: string, managerId: number | null): Promise<void> {
    try {
        await sendNotification('sales.missed_call_dm', text, { managerId, fallbackToGroup: true });
    } catch (e: any) {
        console.warn('[voicebot-dev] сообщение менеджеру не ушло:', e?.message);
    }
}

/** Все номера клиента: из заказа, по которому звоним, затем контактные лица и прочие заказы карточек. */
async function clientPhones(cards: number[], first: string | null): Promise<string[]> {
    const out: string[] = first ? [first] : [];
    if (!cards.length) return out;
    const { data: links, error } = await supabase.from('client_contacts').select('contact_id, orders_count').in('client_id', cards).order('orders_count', { ascending: false }).limit(50);
    if (error) throw new Error(error.message);
    const ids = ((links ?? []) as any[]).map((l) => Number(l.contact_id)).filter((x) => x > 0);
    if (ids.length) {
        const { data: people, error: pErr } = await supabase.from('customers').select('id, phones').in('id', ids);
        if (pErr) throw new Error(pErr.message);
        const byId = new Map(((people ?? []) as any[]).map((x) => [Number(x.id), x]));
        for (const id of ids) for (const ph of ((byId.get(id) as any)?.phones ?? []) as any[]) out.push(String(ph?.number ?? ph ?? ''));
    }
    const { data: orders, error: oErr } = await supabase.from('orders').select('phone').in('customer_id', cards).not('phone', 'is', null).order('created_at', { ascending: false }).limit(50);
    if (oErr) throw new Error(oErr.message);
    for (const o of (orders ?? []) as any[]) out.push(String(o.phone));
    return out;
}

/** Номера клиента, по которым Василиса уже звонила неудачно за последние 90 дней. */
async function failedPhones(clientKey: string, now: Date): Promise<string[]> {
    const { data, error } = await supabase
        .from('sales_rop_now_event')
        .select('outcome:payload->>outcome, dialog:payload->dialog, facts:payload->facts, phone_key:payload->>phone_key')
        .eq('kind', EV_DEV_RESULT)
        .eq('payload->>client_key', clientKey)
        .gte('created_at', new Date(now.getTime() - NO_REPEAT_DAYS * 864e5).toISOString())
        .limit(100);
    if (error) throw new Error(error.message);
    return ((data ?? []) as any[]).filter((r) => r.phone_key && devPhoneFailed(String(r.outcome ?? ''), r.dialog, r.facts)).map((r) => String(r.phone_key));
}

/** «Нет рабочего телефона» в истории карточки: все номера перепробованы. Дальше — поиск номеров по ИНН. */
async function markNoWorkingPhone(clientId: number): Promise<void> {
    await writeClientHistory(clientId, [{ field: 'Нет рабочего телефона', oldValue: null, newValue: 'Василиса не дозвонилась ни по одному номеру карточки' }], VASILISA);
}

/** Звонок не удался: «не туда попали» — номер в «не тот номер»; есть другой номер — клиент снова в списке, в конце. */
async function afterFailedPhone(p: any, clientId: number, facts: BotResultInput['facts'], now: Date): Promise<void> {
    if (facts?.kind === 'wrong' && clientId > 0 && p.phone) await setWrongPhone(clientId, String(p.phone), true, VASILISA);
    const cards = ((p.card_ids ?? []) as any[]).map(Number).filter((x) => x > 0);
    const { data: row } = await supabase.from('sales_client_insight').select('dev_candidate, dev_bot_rank').eq('client_key', p.client_key).maybeSingle();
    const first = (row as any)?.dev_candidate?.last_order_id
        ? ((await supabase.from('orders').select('phone').eq('order_id', Number((row as any).dev_candidate.last_order_id)).maybeSingle()).data as any)?.phone ?? null
        : null;
    const next = nextDevPhone(
        await clientPhones(cards, first),
        await failedPhones(String(p.client_key), now),
        (await Promise.all(cards.map((c) => loadWrongPhones(c)))).flat(),
    );
    if (next) {
        const { error } = await supabase
            .from('sales_client_insight')
            .update({ dev_bot_called_at: null, dev_bot_rank: Number((row as any)?.dev_bot_rank ?? 0) + 1000 })
            .eq('client_key', p.client_key);
        if (error) throw new Error(error.message);
    } else if (clientId > 0) {
        await markNoWorkingPhone(clientId);
    }
}

/** Сколько разговоров со своими клиентами было сегодня (по Москве). */
async function talksToday(now: Date): Promise<number> {
    const from = new Date(`${todayMsk(now)}T00:00:00+03:00`).toISOString();
    const { data, error } = await supabase
        .from('sales_rop_now_event')
        .select('outcome:payload->>outcome, dialog:payload->dialog')
        .eq('kind', EV_DEV_RESULT)
        .gte('created_at', from)
        .limit(1000);
    if (error) throw new Error(error.message);
    return ((data ?? []) as any[]).filter((r) => devTalked(String(r.outcome ?? ''), r.dialog)).length;
}

const VASILISA = { name: 'Василиса (голосовой помощник)', role: 'bot' };

/** Имя и фамилия нашего менеджера — для фразы «с нашей коллегой Еленой общались». */
async function managerName(id: number): Promise<string | null> {
    if (!(id > 0)) return null;
    const { data } = await supabase.from('managers').select('first_name, last_name').eq('id', id).maybeSingle();
    const name = [(data as any)?.first_name, (data as any)?.last_name].filter(Boolean).join(' ').trim();
    return name || null;
}

/**
 * Дата следующего контакта, о которой договорилась Василиса. Дату, поставленную
 * человеком и ещё не наступившую, не трогаем (ЗАКОН: дата следующего контакта
 * неприкосновенна). Дальше года вперёд и не числом — не ставим.
 */
async function saveCallbackDate(clientId: number, facts: BotResultInput['facts'], now: Date): Promise<void> {
    const date = String(facts.callback_date ?? '');
    const today = todayMsk(now);
    const limit = todayMsk(new Date(now.getTime() + 366 * 864e5));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || date <= today || date > limit) return;
    const key = await clientRelationKey(clientId);
    if (key) {
        const { data } = await supabase.from('sales_client_relation').select('next_contact_at, next_contact_manual').eq('client_key', key).maybeSingle();
        const before = data as any;
        if (before?.next_contact_manual && String(before.next_contact_at ?? '') > today) return;
    }
    const said = [facts.callback && `договорились созвониться: ${facts.callback}`, facts.summary].filter(Boolean).join('. ');
    await saveContactNote({
        clientId,
        comment: `Звонила Василиса. ${said || 'Договорились созвониться.'}`,
        nextContactAt: date,
        author: VASILISA.name,
        authorRole: VASILISA.role,
        managerId: null,
    });
}

/** Номер и почта из разговора — в карточку. Возвращает, что записали заново. */
async function saveDictated(clientId: number, facts: BotResultInput['facts']): Promise<string[]> {
    const name = (facts.contact || '').trim() || null;
    const out: string[] = [];
    if (cleanPhone(facts.phone)) {
        const r = await addClientNumber(clientId, { phone: String(facts.phone), name }, VASILISA);
        if (!r.already) out.push(name ? `${r.phone} — ${name}` : r.phone);
    }
    if (cleanEmail(facts.email)) {
        // Почту чаще диктует тот, кому звонили: его имя из карточки звонка.
        const r = await addClientEmail(clientId, { email: String(facts.email), name: name ?? facts.name ?? null }, VASILISA);
        if (!r.already) out.push(r.email);
    }
    return out;
}

/** Менеджер клиента, если он ещё работает; нет — заявку распределит общее правило. */
async function activeManager(id: number): Promise<number | null> {
    if (!(id > 0)) return null;
    const { data } = await supabase.from('managers').select('id').eq('id', id).eq('active', true).maybeSingle();
    return data ? Number((data as any).id) : null;
}

async function muteClient(cardIds: number[], words: string, today: string): Promise<void> {
    if (!cardIds.length) return;
    const { data: cards, error } = await supabase.from('clients').select('id, inn').in('id', cardIds);
    if (error) throw new Error(error.message);
    const keys = Array.from(new Set(((cards ?? []) as any[]).map((c) => String(c.inn ?? '').trim() || `cust:${c.id}`)));
    if (!keys.length) return;
    const { error: upErr } = await supabase
        .from('sales_client_relation')
        .update({ muted: true, muted_reason: `просил не звонить: «${words}» (Василиса, ${today})` })
        .in('client_key', keys);
    if (upErr) throw new Error(upErr.message);
}
