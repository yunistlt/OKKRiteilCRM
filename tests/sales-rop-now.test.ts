import { describe, expect, it } from 'vitest';
import {
    DEFAULT_NOW_SETTINGS as S,
    blockFor,
    clientClock,
    countNoAnswers,
    heldOrderId,
    takenState,
    isDone,
    doneChecklist,
    mailCountsAsAction,
    orderQueue,
    callLaterGate,
    callLaterWindow,
    callLaterTimeError,
    pickCurrent,
    noAnswerGate,
    partialNext,
    missingParts,
    type QueueItem,
} from '@/lib/sales-rop/now-rules';
import { moscowShift, moscowShiftByAddress, moscowShiftByRegion } from '@/lib/own-crm/phone-timezone';

const at = (hhmm: string) => new Date(`2026-12-10T${hhmm}:00+03:00`);
const open = clientClock(0, 11 * 60, S);

function item(p: Partial<QueueItem> & { key: string }): QueueItem {
    return {
        kind: 'call',
        block: 'work',
        amount: 100,
        parts: { action: false, note: false, step: false },
        noAnswers: 0,
        lastNoAnswerAt: null,
        deferred: false,
        clock: open,
        ...p,
    };
}

describe('блок по статусу', () => {
    it('горячие — договор согласован, счёт на оплате, договор на согласовании', () => {
        expect(blockFor({ statusCode: 'availability' })).toBe('hot');
        expect(blockFor({ statusCode: 'prepayed' })).toBe('hot');
        expect(blockFor({ statusCode: 'raschet' })).toBe('hot');
    });
    it('рекламация, производство, отменённые — не работа менеджера', () => {
        expect(blockFor({ statusCode: 'reklamac' })).toBe('off');
        expect(blockFor({ statusCode: 'otgruzen' })).toBe('off');
        expect(blockFor({ statusCode: 'soglasovanie-otmeny' })).toBe('off');
    });
    it('развитие — по причине задачи, а не по статусу последнего заказа', () => {
        expect(blockFor({ statusCode: 'otgruzen', reasonCode: 'development' })).toBe('development');
    });
});

describe('порядок очереди', () => {
    it('горячее раньше остального, внутри блока — дороже первым', () => {
        const q = orderQueue([
            item({ key: 'a', block: 'work', amount: 9_000_000 }),
            item({ key: 'b', block: 'hot', amount: 100_000 }),
            item({ key: 'c', block: 'hot', amount: 500_000 }),
            item({ key: 'd', block: 'development', amount: 50_000_000 }),
        ], at('10:00'), S);
        expect(q.map((x) => x.key)).toEqual(['c', 'b', 'a', 'd']);
    });

    it('отложенные — после новых, развитие — последним', () => {
        const q = orderQueue([
            item({ key: 'd', block: 'development', amount: 9e9 }),
            item({ key: 'p', block: 'postponed' }),
            item({ key: 'n', block: 'new' }),
        ], at('10:00'), S);
        expect(q.map((x) => x.key)).toEqual(['n', 'p', 'd']);
    });

    it('тендеры — блок «Тендеры» (владелец 13.12.2026: рабочие статусы)', () => {
        for (const code of ['tender', 'ozhidanie-vykhoda-tendera', 'dubl-na-tender', 'tender-razmeshen']) {
            expect(blockFor({ statusCode: code })).toBe('tender');
        }
    });

    it('новые — сразу после горячих, раньше заявок в работе', () => {
        const q = orderQueue([
            item({ key: 'w', block: 'work', amount: 9_000_000 }),
            item({ key: 'n', block: 'new', amount: 10_000 }),
            item({ key: 'h', block: 'hot' }),
        ], at('10:00'), S);
        expect(q.map((x) => x.key)).toEqual(['h', 'n', 'w']);
    });

    it('внутри блока — свежие по дате создания первыми, в один день — дороже', () => {
        const q = orderQueue([
            item({ key: 'old', block: 'work', amount: 9_000_000, createdDate: '2024-03-05' }),
            item({ key: 'fresh', block: 'work', amount: 10_000, createdDate: '2026-12-10' }),
            item({ key: 'fresh-big', block: 'work', amount: 500_000, createdDate: '2026-12-10' }),
        ], at('10:00'), S);
        expect(q.map((x) => x.key)).toEqual(['fresh-big', 'fresh', 'old']);
    });

    it('до обеда звонки, после обеда документы; типовой счёт — сразу', () => {
        const list = [
            item({ key: 'call', block: 'hot' }),
            item({ key: 'doc', kind: 'doc', block: 'hot' }),
            item({ key: 'bill', kind: 'doc', block: 'work', urgentDoc: true }),
        ];
        expect(orderQueue(list, at('10:00'), S).map((x) => x.key)).toEqual(['bill', 'call', 'doc']);
        expect(orderQueue(list, at('15:00'), S).map((x) => x.key)).toEqual(['bill', 'doc', 'call']);
    });

    it('клиенту, у которого ночь, не звоним — он ниже', () => {
        const vladivostok = clientClock(7, 12 * 60, S); // у клиента 19:00
        const q = orderQueue([
            item({ key: 'far', block: 'hot', amount: 9e9, clock: vladivostok }),
            item({ key: 'near', block: 'work' }),
        ], at('12:00'), S);
        expect(vladivostok.open).toBe(false);
        expect(q.map((x) => x.key)).toEqual(['near', 'far']);
    });

    it('недозвон уводит заказ на 30 минут, «не могу сейчас» — в конец', () => {
        const now = at('10:50');
        const q = orderQueue([
            item({ key: 'na', block: 'hot', noAnswers: 1, lastNoAnswerAt: at('10:30').toISOString() }),
            item({ key: 'cant', block: 'hot', deferred: true }),
            item({ key: 'ok', block: 'postponed' }),
        ], now, S);
        expect(q.map((x) => x.key)).toEqual(['ok', 'cant', 'na']);
        // Через 30 минут после недозвона заказ вернулся на своё место (владелец 14.12.2026).
        const later = orderQueue([
            item({ key: 'na', block: 'hot', noAnswers: 1, lastNoAnswerAt: at('10:30').toISOString() }),
            item({ key: 'ok', block: 'postponed' }),
        ], at('11:01'), S);
        expect(later[0].key).toBe('na');
    });
});

describe('отработка', () => {
    it('нужны все три: разговор, итог, шаг', () => {
        expect(isDone(item({ key: 'x', parts: { action: true, note: true, step: false } }), S)).toBe(false);
        expect(isDone(item({ key: 'x', parts: { action: true, note: true, step: true } }), S)).toBe(true);
    });
    it('перенос даты без разговора не закрывает', () => {
        expect(isDone(item({ key: 'x', parts: { action: false, note: false, step: true } }), S)).toBe(false);
    });
    it('три недозвона закрывают, два — ещё нет (владелец 11.12.2026)', () => {
        expect(isDone(item({ key: 'x', noAnswers: 2 }), S)).toBe(false);
        expect(isDone(item({ key: 'x', noAnswers: 3 }), S)).toBe(true);
    });
    it('документ закрывается письмом', () => {
        expect(isDone(item({ key: 'x', kind: 'doc', parts: { action: true, note: false, step: false } }), S)).toBe(true);
    });
});

describe('текущий заказ не прыгает', () => {
    it('взятый заказ остаётся, даже если появился дороже', () => {
        const q = orderQueue([
            item({ key: 'big', block: 'hot', amount: 9e9 }),
            item({ key: 'mine', block: 'work' }),
        ], at('10:00'), S);
        expect(pickCurrent(q, 'mine', at('10:00'), S)?.key).toBe('mine');
    });
    it('после «не могу сейчас» берётся следующий', () => {
        const q = orderQueue([
            item({ key: 'mine', block: 'hot', deferred: true }),
            item({ key: 'next', block: 'work' }),
        ], at('10:00'), S);
        expect(pickCurrent(q, 'mine', at('10:00'), S)?.key).toBe('next');
    });
    it('остались только отложенные — по кругу, с ближайшего по времени (владелец 11.12.2026)', () => {
        const q = orderQueue([
            item({ key: 'late', noAnswers: 1, lastNoAnswerAt: at('09:50').toISOString() }), // вернётся 10:20
            item({ key: 'soon', callBackAt: at('10:10').toISOString() }), // перезвон в 10:10
            item({ key: 'mid', noAnswers: 1, lastNoAnswerAt: at('09:45').toISOString() }), // вернётся 10:15
        ], at('10:00'), S);
        expect(pickCurrent(q, null, at('10:00'), S)?.key).toBe('soon');
    });
    it('взятый из круга остаётся на экране, пока не нажали «Дальше»', () => {
        const q = orderQueue([
            item({ key: 'a', noAnswers: 1, lastNoAnswerAt: at('09:40').toISOString() }),
            item({ key: 'b', noAnswers: 1, lastNoAnswerAt: at('09:50').toISOString() }),
        ], at('10:00'), S);
        expect(pickCurrent(q, 'b', at('10:00'), S)?.key).toBe('b');
    });
    it('пусто — только когда в плане ничего не осталось', () => {
        expect(pickCurrent([], null, at('10:00'), S)).toBeNull();
    });
});

describe('часовой пояс клиента', () => {
    it('Новосибирск +4, Уфа +2', () => {
        expect(moscowShift('+7 383 222-33-44')).toBe(4);
        expect(moscowShift('+7 347 222-33-44')).toBe(2);
    });
    it('мобильный — по региону', () => {
        expect(moscowShiftByRegion('Новосибирская область')).toBe(4);
        expect(moscowShiftByRegion('Томская область')).toBe(4);
        expect(moscowShiftByRegion('Омская область')).toBe(3);
        expect(moscowShiftByRegion('Сахалинская область')).toBe(8);
        expect(moscowShiftByRegion('Республика Саха (Якутия)')).toBe(6);
        expect(moscowShiftByRegion('Нижегородская область')).toBe(0);
        expect(moscowShiftByRegion(null)).toBeNull();
    });
});

describe('недозвон по звонкам без ответа', () => {
    it('три набора подряд — один недозвон', () => {
        const r = countNoAnswers([at('10:00').toISOString(), at('10:01').toISOString(), at('10:02').toISOString()], S);
        expect(r.count).toBe(1);
    });
    it('второй — только после возврата заказа', () => {
        expect(countNoAnswers([at('10:00').toISOString(), at('10:20').toISOString()], S).count).toBe(1);
        expect(countNoAnswers([at('10:00').toISOString(), at('10:35').toISOString()], S).count).toBe(2);
    });
    it('заказ выдан раньше времени (по кругу) — звонок после этого новая попытка', () => {
        const r = countNoAnswers([at('10:00').toISOString(), at('10:15').toISOString()], S, [at('10:10').toISOString()]);
        expect(r.count).toBe(2);
        expect(countNoAnswers([at('10:00').toISOString(), at('10:01').toISOString()], S, [at('09:59').toISOString()]).count).toBe(1);
    });
});

describe('перезвонить позже', () => {
    const later = (hhmm: string) => at(hhmm).toISOString();

    it('до назначенного времени заказ ждёт, его не берут', () => {
        const q = orderQueue([
            item({ key: 'a', block: 'hot', amount: 9_000_000, callBackAt: later('15:00') }),
            item({ key: 'b', block: 'development', amount: 100 }),
        ], at('11:00'), S);
        expect(q.map((x) => x.key)).toEqual(['b', 'a']);
        expect(pickCurrent(q, 'a', at('11:00'), S)?.key).toBe('b');
    });

    it('в назначенное время встаёт первым — раньше горячих', () => {
        const q = orderQueue([
            item({ key: 'hot', block: 'hot', amount: 9_000_000 }),
            item({ key: 'cb', block: 'development', amount: 100, callBackAt: later('15:00') }),
        ], at('15:00'), S);
        expect(q[0].key).toBe('cb');
    });

    it('взятый заказ не перебивается, даже когда пришло время перезвона', () => {
        const q = orderQueue([
            item({ key: 'x' }),
            item({ key: 'cb', callBackAt: later('15:00') }),
        ], at('15:05'), S);
        expect(pickCurrent(q, 'x', at('15:05'), S)?.key).toBe('x');
    });

    it('остались только перезвоны на потом — берём ближайший, простоя нет', () => {
        const q = orderQueue([item({ key: 'cb', callBackAt: later('16:00') })], at('12:00'), S);
        expect(pickCurrent(q, null, at('12:00'), S)?.key).toBe('cb');
    });

    it('перезвон не закрывает заказ', () => {
        expect(isDone(item({ key: 'cb', parts: { action: true, note: true, step: false }, callBackAt: later('15:00') }), S)).toBe(false);
    });
});

describe('взятый заказ держится до «Дальше» — одно правило для всех (11.12.2026)', () => {
    const take = (id: number, orderId: number) => ({ id, kind: 'take', payload: { key: `order:${orderId}` } });
    const next = (id: number, orderId: number) => ({ id, kind: 'next', payload: { key: `order:${orderId}` } });

    it('дату перенесли — заказ выпал из дня, но остаётся взятым', () => {
        expect(heldOrderId([take(1, 900385)], new Set([900709]))).toBe(900385);
    });
    it('заказ ещё в составе дня — подтягивать не нужно', () => {
        expect(heldOrderId([take(1, 48884)], new Set([48884]))).toBeNull();
    });
    it('после «Дальше» заказ отпускаем', () => {
        expect(heldOrderId([take(1, 900385), next(2, 900385)], new Set())).toBeNull();
        expect(takenState([take(1, 900385), next(2, 900385)])).toMatchObject({ takenKey: 'order:900385', nextPressed: true });
    });
    it('«Дальше» по прошлому заказу не отпускает новый', () => {
        expect(heldOrderId([take(1, 1), next(2, 1), take(3, 2)], new Set())).toBe(2);
    });
    it('ничего не взято — держать нечего', () => {
        expect(heldOrderId([{ id: 1, kind: 'plan_read', payload: {} }], new Set())).toBeNull();
    });
});

describe('doneChecklist — подсказка «до Дальше»', () => {
    it('звонок: видно, что не хватает только комментария (заказ 53362)', () => {
        const list = doneChecklist({ kind: 'call', block: 'work', parts: { action: true, note: false, step: true } });
        expect(list.map((x) => x.ok)).toEqual([true, false, true]);
        expect(list[1].label).toBe('Комментарий в заказе');
    });
    it('совпадает с isDone: всё отмечено — заказ отработан', () => {
        const parts = { action: true, note: true, step: true };
        expect(doneChecklist({ kind: 'call', block: 'work', parts }).every((x) => x.ok)).toBe(true);
    });
    it('письмо и документ — свои подписи', () => {
        expect(doneChecklist({ kind: 'call', block: 'work', byMail: true, parts: { action: false, note: false, step: false } })[0].label).toBe('Письмо клиенту');
        expect(doneChecklist({ kind: 'doc', block: 'work', parts: { action: false, note: true, step: true } })).toHaveLength(1);
    });
    it('новая заявка — только звонок, дальше по воронке — звонок или письмо (14.12.2026)', () => {
        const parts = { action: false, note: false, step: false };
        expect(mailCountsAsAction('new')).toBe(false);
        expect(mailCountsAsAction('missed')).toBe(false);
        for (const b of ['hot', 'work', 'postponed', 'tender'] as const) expect(mailCountsAsAction(b)).toBe(true);
        expect(doneChecklist({ kind: 'call', block: 'new', parts })[0].label).toBe('Разговор с клиентом');
        expect(doneChecklist({ kind: 'call', block: 'work', parts })[0].label).toBe('Разговор или письмо клиенту');
    });
    it('развитие: два пункта', () => {
        expect(doneChecklist({ kind: 'call', block: 'development', parts: { action: true, note: false, step: false } })).toHaveLength(2);
    });
});

describe('«Перезвонить позже» — только после попыток по всем номерам', () => {
    const keys = (...n: string[]) => new Set(n);
    it('ни одного звонка — нельзя', () => {
        const g = callLaterGate({ phones: ['+7 (927) 476-86-05'], dialedKeys: keys(), talked: false });
        expect(g.allowed).toBe(false);
        expect(g.hint).toContain('+7 (927) 476-86-05');
    });
    it('два номера, набран один — нельзя, видно какой не набран', () => {
        const g = callLaterGate({ phones: ['8-8652-95-53-34', '8652-34-99-24'], dialedKeys: keys('8652955334'), talked: false });
        expect(g.allowed).toBe(false);
        expect(g.phones).toEqual([
            { number: '8-8652-95-53-34', dialed: true },
            { number: '8652-34-99-24', dialed: false },
        ]);
        expect(g.hint).toContain('8652-34-99-24');
    });
    it('набраны все номера — можно', () => {
        const g = callLaterGate({ phones: ['79292133766', '+7 343 272-68-28'], dialedKeys: keys('9292133766', '3432726828'), talked: false });
        expect(g.allowed).toBe(true);
    });
    it('был разговор — можно, даже если другие номера не набраны', () => {
        const g = callLaterGate({ phones: ['79292133766', '+7 343 272-68-28'], dialedKeys: keys(), talked: true });
        expect(g.allowed).toBe(true);
    });
});

describe('«Перезвонить позже» — только в рабочее время', () => {
    const m = (hhmm: string) => { const [h, mm] = hhmm.split(':').map(Number); return h * 60 + mm; };
    it('пояс не известен — до конца нашего дня', () => {
        const w = callLaterWindow(null, S);
        expect(callLaterTimeError(m('17:30'), m('12:00'), w)).toBeNull();
        expect(callLaterTimeError(m('19:00'), m('12:00'), w)).toContain('нерабочее время');
    });
    it('клиент на +4 к Москве: после 14:00 по Москве у него конец дня', () => {
        const w = callLaterWindow(4, S);
        expect(callLaterTimeError(m('13:30'), m('12:00'), w)).toBeNull();
        expect(callLaterTimeError(m('15:00'), m('12:00'), w)).toContain('до 14:00');
    });
    it('прошедшее время — нельзя', () => {
        expect(callLaterTimeError(m('11:00'), m('12:00'), callLaterWindow(null, S))).toContain('уже прошло');
    });
    it('у клиента день кончился — подсказка про дату следующего контакта', () => {
        expect(callLaterTimeError(m('15:00'), m('14:30'), callLaterWindow(4, S))).toContain('дату следующего контакта');
    });
});

describe('carriesOver — перенос несделанной задачи', () => {
    it('дата контакта завтра — не переносим, встанет в день по дате', async () => {
        const { carriesOver } = await import('@/lib/sales-rop/now-rules');
        expect(carriesOver('2026-12-15', '2026-12-14')).toBe(false);
        expect(carriesOver('2026-12-14', '2026-12-14')).toBe(false);
    });
    it('даты нет или прошла — переносим', async () => {
        const { carriesOver } = await import('@/lib/sales-rop/now-rules');
        expect(carriesOver(null, '2026-12-14')).toBe(true);
        expect(carriesOver('', '2026-12-14')).toBe(true);
        expect(carriesOver('2026-12-11', '2026-12-14')).toBe(true);
    });
});

describe('пояс по юридическому адресу', () => {
    it('по индексу', () => {
        expect(moscowShiftByAddress('350010, г. Краснодар, ул. Им. Петра Метальникова, дом 1')).toBe(0);
        expect(moscowShiftByAddress('620014, г. Екатеринбург, ул. Ленина, 1')).toBe(2);
        expect(moscowShiftByAddress('630099, Новосибирская обл, г Новосибирск')).toBe(4);
        expect(moscowShiftByAddress('443001, г. Самара')).toBe(1);
        expect(moscowShiftByAddress('690091, г. Владивосток')).toBe(7);
        expect(moscowShiftByAddress('236000, г. Калининград')).toBe(-1);
        expect(moscowShiftByAddress('603016, Нижегородская обл, г Нижний Новгород')).toBe(0);
    });
    it('без индекса — по названию', () => {
        expect(moscowShiftByAddress('г Омск, ул Ленина')).toBe(3);
        expect(moscowShiftByAddress('Московская область, г Химки')).toBe(0);
    });
    it('не узнали — null', () => {
        expect(moscowShiftByAddress('г. Краснодар, ул. Красная')).toBeNull();
        expect(moscowShiftByAddress('100000, Казахстан, г. Караганда')).toBeNull();
        expect(moscowShiftByAddress(null)).toBeNull();
    });
});

describe('кнопка «Не дозвонились» — только после настоящего звонка (владелец 14.12.2026)', () => {
    const since = at('10:00').toISOString();
    const call = (hhmm: string, talk = false, key = '9785081547') => ({ key, startedAt: at(hhmm).toISOString(), talk });
    it('звонка не было — кнопка неактивна', () => {
        expect(noAnswerGate({ phones: ['+7 978 508-15-47'], calls: [], since }).allowed).toBe(false);
    });
    it('звонок до открытия карточки не считается', () => {
        expect(noAnswerGate({ phones: ['+7 978 508-15-47'], calls: [call('09:55')], since }).allowed).toBe(false);
    });
    it('звонок на другой номер не считается', () => {
        expect(noAnswerGate({ phones: ['+7 978 508-15-47'], calls: [call('10:05', false, '9001112233')], since }).allowed).toBe(false);
    });
    it('звонок клиенту без разговора — активна', () => {
        expect(noAnswerGate({ phones: ['+7 978 508-15-47'], calls: [call('10:05')], since })).toEqual({ allowed: true, hint: null });
    });
    it('был разговор — неактивна, надо записать итог', () => {
        const g = noAnswerGate({ phones: ['+7 978 508-15-47'], calls: [call('10:05'), call('10:07', true)], since });
        expect(g.allowed).toBe(false);
        expect(g.hint).toMatch(/разговор/);
    });
    it('любой из номеров клиента', () => {
        expect(noAnswerGate({ phones: ['+7 495 000-00-00', '8 (978) 508-15-47'], calls: [call('10:05')], since }).allowed).toBe(true);
    });
});

describe('«Дальше» при 2 из 3 — временно (владелец 14.12.2026)', () => {
    const two = { action: true, note: false, step: true };
    it('2 из 3 открывают «Дальше», 1 из 3 — нет', () => {
        expect(partialNext(item({ key: 'a', parts: two }), S)).toBe(true);
        expect(partialNext(item({ key: 'a', parts: { action: true, note: false, step: false } }), S)).toBe(false);
    });
    it('всё сделано — это не неполное «Дальше»', () => {
        expect(partialNext(item({ key: 'a', parts: { action: true, note: true, step: true } }), S)).toBe(false);
    });
    it('вернувшийся на доработку — второй раз неполным не пройти', () => {
        expect(partialNext(item({ key: 'a', parts: two, rework: true }), S)).toBe(false);
    });
    it('настройка 3 выключает правило', () => {
        expect(partialNext(item({ key: 'a', parts: two }), { ...S, partialNextMin: 3 })).toBe(false);
    });
    it('не для пропущенных, документов и развития', () => {
        expect(partialNext(item({ key: 'a', parts: two, kind: 'doc' }), S)).toBe(false);
        expect(partialNext(item({ key: 'a', parts: two, block: 'development' }), S)).toBe(false);
        expect(partialNext(item({ key: 'a', parts: two, missed: { state: 'open', missedAt: '', phone: '1', attempts: 0, lastAttemptAt: null } }), S)).toBe(false);
    });
    it('пишем, какого пункта не хватило', () => {
        expect(missingParts(two)).toEqual(['note']);
    });
    it('доработка встаёт в конец очереди, но раньше ждущих недозвона', () => {
        const q = orderQueue([
            item({ key: 'rework', parts: two, rework: true, amount: 999 }),
            item({ key: 'fresh', amount: 1 }),
            item({ key: 'cant', deferred: true }),
            item({ key: 'wait', noAnswers: 1, lastNoAnswerAt: at('10:50').toISOString() }),
        ], at('11:00'), S);
        expect(q.map((x) => x.key)).toEqual(['fresh', 'cant', 'rework', 'wait']);
    });
});
