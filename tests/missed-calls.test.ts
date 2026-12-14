import { describe, expect, it } from 'vitest';
import {
    closedByOrderStatus,
    calledExtensions,
    collapseAttempts,
    evaluateTask,
    formatPhone,
    isMissedIncoming,
    isNeighbour,
    isWorkTime,
    missedReason,
    nextAttemptAt,
    nextWorkStart,
    parsePhoneList,
    parseRetrySteps,
    phoneKey,
    skipReason,
    talkingAt,
    totalAttempts,
    type RawCallLite,
} from '@/lib/sales-rop/missed-calls-rules';
import {
    DEFAULT_NOW_SETTINGS as S,
    clientClock,
    doneChecklist,
    isDone,
    orderQueue,
    pickCurrent,
    whyHere,
    type QueueItem,
} from '@/lib/sales-rop/now-rules';

const H = { startHour: 9, endHour: 21 };
const STEPS = parseRetrySteps('15,120,утро');
// 10.12.2026 — четверг, 11.12 — пятница, 12–13.12 — выходные.
const msk = (day: string, hhmm: string) => new Date(`2026-12-${day}T${hhmm}:00+03:00`);
const iso = (day: string, hhmm: string) => msk(day, hhmm).toISOString();

const noAnswerLegs = { cdr: [{ extension_name: '12037*099@corp.telphin.ru', result: 'not answered' }, { extension_name: '12037*120@corp.telphin.ru', result: 'not answered' }] };
const talkLegs = { cdr: [{ extension_name: '12037*120@corp.telphin.ru', result: 'answered', record_uuid: 'r1' }] };

function call(p: Partial<RawCallLite>): RawCallLite {
    return {
        telphin_call_id: Math.random().toString(36).slice(2),
        direction: 'incoming',
        from_number_normalized: '9810277305',
        to_number_normalized: '4993504490',
        started_at: iso('10', '12:00'),
        raw_payload: noAnswerLegs,
        recording_url: null,
        ...p,
    };
}

describe('номер', () => {
    it('ключ — последние 10 цифр, не зависит от записи', () => {
        expect(phoneKey('+7 (981) 027-73-05')).toBe('9810277305');
        expect(phoneKey('89810277305')).toBe('9810277305');
        expect(phoneKey('120')).toBeNull();
    });
    it('для человека: +7 981 027-73-05', () => {
        expect(formatPhone('89810277305')).toBe('+7 981 027-73-05');
    });
});

describe('пропущенный входящий', () => {
    it('ноги есть, никто не взял — пропущенный', () => {
        expect(isMissedIncoming(call({}))).toBe(true);
    });
    it('без ног — данные неполные, не считаем', () => {
        expect(isMissedIncoming(call({ raw_payload: {} }))).toBe(false);
    });
    it('есть запись или ответ — это разговор', () => {
        expect(isMissedIncoming(call({ raw_payload: talkLegs }))).toBe(false);
        expect(isMissedIncoming(call({ recording_url: 'https://x' }))).toBe(false);
    });
    it('исходящий — не пропущенный', () => {
        expect(isMissedIncoming(call({ direction: 'outgoing' }))).toBe(false);
    });
    it('добавочные из ног звонка', () => {
        expect(calledExtensions(noAnswerLegs)).toEqual(['099', '120']);
    });
});

describe('отсев мусора', () => {
    const none = new Set<string>();
    it('скрытый, внутренний, короткий', () => {
        expect(skipReason({ phone: '', ignoreKeys: none })).toMatch(/скрыт/);
        expect(skipReason({ phone: 'anonymous', ignoreKeys: none })).toMatch(/скрыт/);
        expect(skipReason({ phone: '120', ignoreKeys: none })).toMatch(/Внутренний/);
        expect(skipReason({ phone: '4951234', ignoreKeys: none })).toMatch(/Внутренний/);
    });
    it('список исключений и поставщики по разбору ИИ-РОПа', () => {
        expect(skipReason({ phone: '+79810277305', ignoreKeys: parsePhoneList('8 981 027-73-05, 89990000000') })).toMatch(/исключений/);
        expect(skipReason({ phone: '+79810277305', ignoreKeys: none, notClientKeys: new Set(['9810277305']) })).toMatch(/Поставщик/);
    });
    it('обычный номер клиента — задача нужна', () => {
        expect(skipReason({ phone: '+79810277305', ignoreKeys: none })).toBeNull();
    });
    it('автообзвон: соседние номера с одинаковым началом', () => {
        expect(isNeighbour('9049533485', '9049533473', 8)).toBe(true);
        expect(isNeighbour('9330919073', '9330919076', 8)).toBe(true);
        expect(isNeighbour('9049533485', '9049533485', 8)).toBe(false);
        expect(isNeighbour('9049533485', '9380949914', 8)).toBe(false);
    });
});

describe('шаги дозвона', () => {
    it('настройка «15,120,утро», битая — по умолчанию', () => {
        expect(STEPS).toEqual([15, 120, 'morning']);
        expect(parseRetrySteps('абв')).toEqual([15, 120, 'morning']);
        expect(totalAttempts(STEPS)).toBe(4);
    });
    it('рабочее время — будни с 9 до 21 по Москве', () => {
        expect(isWorkTime(msk('10', '12:00'), H)).toBe(true);
        expect(isWorkTime(msk('10', '22:00'), H)).toBe(false);
        expect(isWorkTime(msk('12', '12:00'), H)).toBe(false);
        expect(nextWorkStart(msk('11', '22:00'), H).toISOString()).toBe(iso('14', '09:00'));
    });
    const base = { firstMissedAt: iso('10', '12:00'), graceSeconds: 60, steps: STEPS, hours: H };
    it('первая попытка — сразу, после паузы', () => {
        expect(nextAttemptAt({ ...base, attempts: 0, lastAttemptAt: null })?.toISOString()).toBe(iso('10', '12:01'));
    });
    it('в нерабочее время — с начала рабочего дня', () => {
        expect(nextAttemptAt({ ...base, firstMissedAt: iso('11', '23:30'), attempts: 0, lastAttemptAt: null })?.toISOString()).toBe(iso('14', '09:00'));
    });
    it('дальше 15 минут, 2 часа, утро следующего рабочего дня, потом конец', () => {
        expect(nextAttemptAt({ ...base, attempts: 1, lastAttemptAt: iso('10', '12:05') })?.toISOString()).toBe(iso('10', '12:20'));
        expect(nextAttemptAt({ ...base, attempts: 2, lastAttemptAt: iso('10', '12:20') })?.toISOString()).toBe(iso('10', '14:20'));
        expect(nextAttemptAt({ ...base, attempts: 3, lastAttemptAt: iso('11', '14:20') })?.toISOString()).toBe(iso('14', '09:00'));
        expect(nextAttemptAt({ ...base, attempts: 4, lastAttemptAt: iso('14', '09:10') })).toBeNull();
    });
    it('гудки подряд — одна попытка', () => {
        expect(collapseAttempts([iso('10', '12:05'), iso('10', '12:06'), iso('10', '12:30')]).count).toBe(2);
    });
});

describe('задача по звонкам с номером', () => {
    const base = { firstMissedAt: iso('10', '12:00'), graceSeconds: 60, steps: STEPS, hours: H };
    it('разговор (входящий или исходящий) закрывает задачу', () => {
        const ev = evaluateTask({ ...base, calls: [call({ direction: 'outgoing', started_at: iso('10', '12:10'), raw_payload: talkLegs })] });
        expect(ev.state).toBe('talked');
        expect(ev.firstCallbackAt).toBe(iso('10', '12:10'));
    });
    it('исходящий без ответа — попытка, задача остаётся и ждёт шага', () => {
        const ev = evaluateTask({ ...base, calls: [call({ direction: 'outgoing', started_at: iso('10', '12:05') })] });
        expect(ev).toMatchObject({ state: 'open', attempts: 1, nextAttemptAt: iso('10', '12:20') });
    });
    it('все попытки без ответа — «не дозвонились»', () => {
        const ev = evaluateTask({
            ...base,
            calls: ['10T12:05', '10T12:25', '10T14:30', '11T09:05'].map((t) => {
                const [d, h] = t.split('T');
                return call({ direction: 'outgoing', started_at: iso(d, h) });
            }),
        });
        expect(ev).toMatchObject({ state: 'gave_up', attempts: 4 });
    });
    it('звонки до пропущенного не считаются', () => {
        const ev = evaluateTask({ ...base, calls: [call({ direction: 'outgoing', started_at: iso('10', '11:00'), raw_payload: talkLegs })] });
        expect(ev.state).toBe('open');
    });
    it('человек позвонил снова после нашей попытки — звонить сейчас, а не ждать шага', () => {
        const ev = evaluateTask({
            ...base,
            lastMissedAt: iso('10', '12:08'),
            calls: [call({ direction: 'outgoing', started_at: iso('10', '12:05') })],
        });
        expect(ev.nextAttemptAt).toBe(iso('10', '12:08'));
    });
});

describe('причина в плане дня', () => {
    it('время, номер, кто и сколько раз', () => {
        expect(missedReason({
            phone: '89810277305', firstMissedAt: iso('10', '12:00'), lastMissedAt: iso('10', '12:30'),
            missedCount: 2, attempts: 1, orderCreated: true, clientKnown: false,
        }, '2026-12-10')).toBe('Пропущенный звонок 2 раза, последний в 12:30 с +7 981 027-73-05 — новый номер, заявка заведена по звонку. Уже набирали: 1. Перезвонить');
    });
});

describe('известный клиент без живого заказа', () => {
    it('известный клиент без живого заказа — причина говорит об этом', () => {
        expect(missedReason({
            phone: '89510713174', firstMissedAt: iso('10', '12:00'), lastMissedAt: iso('10', '12:00'),
            missedCount: 1, attempts: 0, orderCreated: false, clientKnown: true, hasOrder: false,
        }, '2026-12-10')).toBe('Пропущенный звонок в 12:00 с +7 951 071-31-74 — звонил клиент, живого заказа нет — если это заявка, заведите заказ после разговора. Перезвонить');
    });
});

describe('пропущенный в «Моём дне»', () => {
    const now = msk('10', '12:30');
    const open = clientClock(0, 12 * 60 + 30, S);
    function item(p: Partial<QueueItem> & { key: string }): QueueItem {
        return {
            kind: 'call', block: 'work', amount: 100,
            parts: { action: false, note: false, step: false },
            noAnswers: 0, lastNoAnswerAt: null, deferred: false, clock: open,
            ...p,
        };
    }
    const missed = (key: string, at: string, extra: Partial<QueueItem> = {}) => item({
        key, block: 'missed',
        parts: { action: false, note: true, step: true },
        missed: { state: 'open', missedAt: at, phone: '+7 981 027-73-05', attempts: 0, lastAttemptAt: null },
        ...extra,
    });

    it('выше всего: горячих, обещанного перезвона и счёта на типовой товар', () => {
        const q = orderQueue([
            item({ key: 'hot', block: 'hot', amount: 9_000_000 }),
            item({ key: 'promised', callBackAt: iso('10', '12:00') }),
            item({ key: 'doc', kind: 'doc', urgentDoc: true }),
            missed('m', iso('10', '12:25')),
        ], now, S);
        expect(q[0].key).toBe('m');
    });
    it('несколько пропущенных — свежий первым', () => {
        const q = orderQueue([missed('old', iso('10', '11:00')), missed('new', iso('10', '12:20'))], now, S);
        expect(q.map((x) => x.key)).toEqual(['new', 'old']);
    });
    it('у клиента нерабочее время — всё равно первым: он сам только что звонил', () => {
        const night = clientClock(8, 12 * 60 + 30, S);
        const q = orderQueue([item({ key: 'hot', block: 'hot' }), missed('m', iso('10', '12:25'), { clock: night })], now, S);
        expect(q[0].key).toBe('m');
    });
    it('взятый заказ не перебивается: менеджер заканчивает текущее дело', () => {
        const q = orderQueue([item({ key: 'cur', block: 'work' }), missed('m', iso('10', '12:25'))], now, S);
        expect(pickCurrent(q, 'cur', now, S)?.key).toBe('cur');
        expect(pickCurrent(q, null, now, S)?.key).toBe('m');
    });
    it('ждёт следующей попытки — уходит вниз, причина человеческими словами', () => {
        const waiting = missed('m', iso('10', '12:00'), {
            callBackAt: iso('10', '12:45'),
            missed: { state: 'open', missedAt: iso('10', '12:00'), phone: '', attempts: 1, lastAttemptAt: iso('10', '12:30') },
        });
        const q = orderQueue([item({ key: 'w' }), waiting], now, S);
        expect(q.map((x) => x.key)).toEqual(['w', 'm']);
        expect(whyHere(waiting, now, S)).toBe('Не дозвонились — следующая попытка в 12:45 по Москве');
    });
    it('звонил ночью или в выходной — ждёт утра, без слова «не дозвонились»', () => {
        const night = missed('m', iso('10', '23:00'), { callBackAt: iso('11', '09:00') });
        expect(whyHere(night, now, S)).toBe('Звонил в нерабочее время — перезвонить в 11.12 09:00 по Москве');
    });
    it('закрыт разговором или исчерпанием попыток — отработан; недозвоны заказа его не закрывают', () => {
        expect(isDone(missed('m', iso('10', '12:00')), S)).toBe(false);
        expect(isDone(missed('m', iso('10', '12:00'), { noAnswers: 9 }), S)).toBe(false);
        expect(isDone(item({ key: 'm', missed: { state: 'talked', missedAt: iso('10', '12:00'), phone: '', attempts: 0, lastAttemptAt: null } }), S)).toBe(true);
        expect(isDone(item({ key: 'm', missed: { state: 'gave_up', missedAt: iso('10', '12:00'), phone: '', attempts: 4, lastAttemptAt: null } }), S)).toBe(true);
    });
    it('подсказка до «Дальше» — куда звонить', () => {
        expect(doneChecklist(missed('m', iso('10', '12:00')))[0].label).toContain('+7 981 027-73-05');
    });
});

describe('заявка задачи закрыта менеджером', () => {
    const working = new Set(['novyi-1', 'v-proscete']);
    const service = new Set(['reklamaciya']);
    it('заявка задачи ушла в спам — задача закрывается (№900915)', () => {
        expect(closedByOrderStatus({ orderCreated: true, status: 'spam-zayavka', working, service })).toBe(true);
    });
    it('заявка задачи в работе — задача остаётся', () => {
        expect(closedByOrderStatus({ orderCreated: true, status: 'novyi-1', working, service })).toBe(false);
    });
    it('заказ известного клиента отменён — задача остаётся', () => {
        expect(closedByOrderStatus({ orderCreated: false, status: 'spam-zayavka', working, service })).toBe(false);
    });
    it('рекламация — не закрытие', () => {
        expect(closedByOrderStatus({ orderCreated: true, status: 'reklamaciya', working, service })).toBe(false);
    });
});

describe('пропущенный во время разговора', () => {
    // Случай 14.12.2026, АО НПП Радиосвязь: исходящий 09:47:17 на 153 с, входящий с того же номера в 09:48:19.
    const talk = call({ direction: 'outgoing', started_at: '2026-12-07T09:47:17Z', duration_sec: 153, raw_payload: talkLegs, recording_url: 'https://x' });
    it('пришёл, пока шёл разговор, — не задача', () => {
        expect(talkingAt('2026-12-07T09:48:19Z', [talk])).toBe(true);
    });
    it('пришёл после конца разговора — задача', () => {
        expect(talkingAt('2026-12-07T09:50:30Z', [talk])).toBe(false);
    });
    it('звонок без разговора не в счёт', () => {
        const dial = call({ direction: 'outgoing', started_at: '2026-12-07T09:47:17Z', duration_sec: 153 });
        expect(talkingAt('2026-12-07T09:48:19Z', [dial])).toBe(false);
    });
});
