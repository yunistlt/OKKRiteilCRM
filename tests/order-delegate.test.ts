/** «Передать в работу» Семёну и Василисе из «Моего дня» — правила. */
import { planBrief } from '@/lib/sales-rop/now-reasons';
import { describe, expect, it } from 'vitest';
import {
    callCut, callName, callNote, callReached, delegateProblem, delegationOf, openForCall, orderCallGreeting, orderCallOpening, orderCallPrompt, orderLetterProblem, personName, type DelegateEvent,
} from '@/lib/sales-rop/delegate-rules';
import { DEFAULT_NOW_SETTINGS, isDone, orderQueue, pickCurrent, whyHere, clientClock, type QueueItem } from '@/lib/sales-rop/now-rules';

const now = new Date('2026-12-23T09:00:00Z');
const at = (min: number) => new Date(now.getTime() - min * 60e3).toISOString();
const card = (x: object = {}) => ({ kind: 'call', block: 'work', orderId: 5, phone: '+7 495 111-22-33', email: 'a@b.ru', ...x });
const ev = (id: number, kind: string, payload: object, min = 10, order = 5): DelegateEvent => ({ id, kind, order_id: order, payload, created_at: at(min) });

describe('кого можно передать', () => {
    it('обычный звонок — обоим', () => {
        expect(delegateProblem(card(), 'vasilisa')).toBeNull();
        expect(delegateProblem(card(), 'semen')).toBeNull();
    });
    it('без телефона и без почты — нельзя', () => {
        expect(delegateProblem(card({ phone: null }), 'vasilisa')).toMatch('телефона');
        expect(delegateProblem(card({ email: null }), 'semen')).toMatch('почты');
        expect(delegateProblem(card({ email: 'a@b.ru, c@d.ru' }), 'semen')).toMatch('почты');
    });
    it('новой заявке письмо не заменяет звонок', () => {
        expect(delegateProblem(card({ block: 'new' }), 'semen')).toMatch('звонок');
        expect(delegateProblem(card({ block: 'new' }), 'vasilisa')).toBeNull();
    });
    it('пропущенный, письмо клиента, задача, документ и развитие остаются менеджеру', () => {
        for (const x of [{ missed: {} }, { mail: {} }, { byMail: true }, { kind: 'task' }, { kind: 'doc' }, { block: 'development' }, { done: true }]) {
            expect(delegateProblem(card(x), 'vasilisa')).not.toBeNull();
        }
    });
});

describe('состояние поручения', () => {
    const given = ev(1, 'delegate', { agent: 'vasilisa' });
    it('ждёт, сделано, не вышло', () => {
        expect(delegationOf([given], 5, now)?.state).toBe('waiting');
        expect(delegationOf([given, ev(3, 'delegate_result', { delegate_id: 1, ok: true, text: 'ок' })], 5, now)).toMatchObject({ state: 'done', text: 'ок' });
        expect(delegationOf([given, ev(3, 'delegate_result', { delegate_id: 1, ok: false, text: 'нет' })], 5, now)?.state).toBe('failed');
        expect(delegationOf([given], 6, now)).toBeNull();
    });
    it('не успели за три часа или звонок сорвался — возвращается менеджеру', () => {
        expect(delegationOf([ev(1, 'delegate', { agent: 'semen' }, 181)], 5, now)?.text).toMatch('не успел —');
        expect(delegationOf([given, ev(2, 'delegate_call', { delegate_id: 1 }, 16)], 5, now)?.state).toBe('failed');
        expect(delegationOf([ev(1, 'delegate', { agent: 'vasilisa' }, 200), ev(2, 'delegate_call', { delegate_id: 1 }, 5)], 5, now)?.state).toBe('waiting');
    });
    it('передали второй раз — смотрим последнее поручение', () => {
        const events = [given, ev(2, 'delegate_result', { delegate_id: 1, ok: false }), ev(3, 'delegate', { agent: 'semen' }, 1)];
        expect(delegationOf(events, 5, now)).toMatchObject({ agent: 'semen', state: 'waiting' });
    });
    it('в звонок — только разобранный, не взятый и не просроченный', () => {
        const plan = { goal: 'g', question: 'q', facts: [] };
        const ready = ev(2, 'delegate_ready', { delegate_id: 1, plan });
        expect(openForCall([given], now)).toHaveLength(0);
        expect(openForCall([given, ready], now)[0].plan).toEqual(plan);
        expect(openForCall([given, ready, ev(3, 'delegate_call', { delegate_id: 1 })], now)).toHaveLength(0);
        expect(openForCall([ev(1, 'delegate', { agent: 'vasilisa' }, 181), ready], now)).toHaveLength(0);
    });
});

describe('запись в заказ после звонка', () => {
    const talk = [{ who: 'client', text: 'Да, думаем' }];
    it('поговорили — итог словами', () => {
        const facts = { kind: 'client', summary: 'Решат после праздников.', callback: '12 января' } as any;
        expect(callReached('done', talk, facts)).toBe(true);
        expect(callNote('done', facts, true)).toBe('Звонила клиенту. Решат после праздников. Перезвонить: 12 января.');
    });
    it('недозвон, автоответчик и чужой номер разговором не считаются', () => {
        expect(callReached('no_answer', [], {})).toBe(false);
        expect(callReached('done', talk, { kind: 'unknown' } as any)).toBe(false);
        expect(callReached('done', talk, { kind: 'wrong' } as any)).toBe(false);
        expect(callNote('no_answer', {}, false)).toMatch('не дозвонилась');
        expect(callNote('done', { kind: 'wrong' } as any, false)).toMatch('не тот номер');
    });
    it('соединила с менеджером — контакт состоялся', () => {
        expect(callReached('transferred', [], {})).toBe(true);
        expect(callNote('transferred', {}, true)).toMatch('Соединила клиента с менеджером');
    });
});

it('обрыв — это не дошли до дела; отказ, просьба перезвонить и ответ — нет', () => {
    const talk = [{ who: 'client', text: 'Алло' }];
    expect(callCut('hung_up', talk, { kind: 'client' })).toBe(true);
    expect(callReached('hung_up', talk, { kind: 'client' })).toBe(false);
    expect(callCut('hung_up', talk, { kind: 'client', summary: 'Связь прервалась', unfinished: 'yes' })).toBe(true);
    expect(callCut('hung_up', talk, { kind: 'client', summary: 'Отказались' })).toBe(false);
    expect(callCut('hung_up', talk, { kind: 'client', callback: 'завтра', unfinished: 'yes' })).toBe(false);
    expect(callCut('hung_up', talk, { stop: 'не звоните' })).toBe(false);
    expect(callCut('hung_up', [], {})).toBe(false);
    expect(callCut('done', talk, { kind: 'client' })).toBe(false);
});

describe('письмо Семёна без просмотра', () => {
    const source = '900123\nШкаф 1 800×600 — 5 шт.';
    const letter = (text: string, subject = 'По вашему заказу') => ({ subject, text: `${text} ${'Подскажите, пожалуйста, какое решение приняли. '.repeat(2)}` });
    it('числа только из заказа', () => {
        expect(orderLetterProblem(source, letter('По заказу 900123 считали шкаф 1800×600, 5 шт.'))).toBeNull();
        expect(orderLetterProblem(source, letter('Готовы отдать за 45 000 рублей.'))).toMatch('45000');
    });
    it('без ссылок, адресов и служебных знаков', () => {
        expect(orderLetterProblem(source, letter('Пишите на sale@x.ru.'))).toMatch('ссылка');
        expect(orderLetterProblem(source, letter('Здравствуйте, {имя}.'))).toMatch('служебные');
        expect(orderLetterProblem(source, { subject: '', text: 'x'.repeat(100) })).toMatch('тема');
    });
});

describe('очередь дня', () => {
    const s = DEFAULT_NOW_SETTINGS;
    const item = (key: string, x: Partial<QueueItem> = {}): QueueItem => ({
        key, kind: 'call', block: 'work', amount: 1, parts: { action: false, note: false, step: false }, noAnswers: 0, lastNoAnswerAt: null,
        deferred: false, clock: clientClock(0, 720, s), ...x,
    });
    it('переданный остаётся в дне, но менеджеру не выдаётся', () => {
        const q = orderQueue([item('a', { block: 'hot', delegatedWait: 'Передан: Василиса звонит клиенту' }), item('b')], now, s);
        expect(q.map((x) => x.key)).toEqual(['b', 'a']);
        expect(pickCurrent(q, 'a', now, s)?.key).toBe('b');
        expect(whyHere(q[1], now, s)).toMatch('Василиса');
        expect(pickCurrent([q[1]], null, now, s)).toBeNull();
    });
    it('после звонка остаётся только следующий шаг', () => {
        expect(isDone(item('a', { parts: { action: true, note: true, step: false } }), s)).toBe(false);
        expect(isDone(item('a', { parts: { action: true, note: true, step: true } }), s)).toBe(true);
    });
});

it('резюме в списке: совет ИИ-РОПа, иначе сводка Анны, иначе ничего', () => {
    const anna = { insights: { summary: 'Ждут счёт', recommendations: ['Отправить счёт'] } as any, computedAt: '2026-12-22T10:00:00Z' };
    expect(planBrief({ action: 'Позвонить', why: 'обещали ответ' }, anna)).toEqual({ from: 'ИИ-РОП', what: 'Позвонить', why: 'обещали ответ' });
    expect(planBrief(null, anna)).toEqual({ from: 'Анна, 22.12', what: 'Отправить счёт', why: 'Ждут счёт' });
    expect(planBrief(null, undefined)).toBeNull();
});

it('заметка в поле имени — не имя', () => {
    expect(personName('Звонок от 79151234567', null)).toBeNull();
    expect(personName('Иван', null, 'Петров')).toBe('Иван Петров');
});

it('по телефону — имя и отчество или имя и фамилия, не всё ФИО', () => {
    expect(callName('Косаткин Антон Алексеевич')).toBe('Антон Алексеевич');
    expect(callName('Ксения Анатольевна Гуменюк')).toBe('Ксения Анатольевна');
    expect(callName('Савин Пётр Ильич')).toBe('Пётр Ильич');
    expect(callName('Лариса Хоменко')).toBe('Лариса Хоменко');
    expect(callName('Валерий ИИ-Лид')).toBe('Валерий');
    expect(callName('Лид')).toBeNull();
    expect(callName(null)).toBeNull();
});

it('снявшему трубку завод и себя не называет', () => {
    expect(orderCallGreeting('Антон Алексеевич')).toBe('Алло, добрый день! Антон Алексеевич?');
    expect(orderCallOpening('Антон Алексеевич')).not.toContain('ЗМК');
    expect(orderCallGreeting(null, true)).not.toContain('ЗМК');
});

it('сценарий звонка: цель и факты есть, пустот шаблона нет', () => {
    const p = orderCallPrompt({ company: 'ООО Ромашка', person: null, orderNumber: '900123', colleague: 'Елена', plan: { goal: 'узнать решение', question: 'Что решили?', facts: ['Считали шкафы'] } });
    expect(p).toContain('ООО Ромашка');
    expect(p).toContain('- Считали шкафы');
    expect(p).not.toMatch(/undefined|null/);
    expect(p).toContain('сама не произноси');
    expect(p).not.toContain('ЭТО ПЕРЕЗВОН');
});
