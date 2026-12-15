import { describe, it, expect } from 'vitest';
import { agreedContact, focusReason, lateAgainstAgreement, phoneRemark, type DealControl } from '@/lib/sales-rop/focus-rules';

// Случаи — из разбора владельца 15.12.2026.
const reason = (p: { invoice?: boolean; big?: boolean; postponed?: boolean; contact: string | null; days?: number; control?: DealControl; today?: string }) =>
    focusReason({
        today: p.today ?? '2026-12-15',
        invoice: p.invoice ?? false,
        big: p.big ?? true,
        postponed: p.postponed ?? true,
        contactDate: p.contact,
        productionDays: p.days ?? null,
        control: p.control ?? null,
    });

describe('заказы в фокусе', () => {
    it('отложен с понятной датой — не в фокусе до этого дня (47744, 900290)', () => {
        expect(reason({ contact: '2027-01-21' })).toBeNull();
        expect(reason({ contact: '2026-12-17', today: '2026-12-16' })).toBeNull();
        expect(reason({ contact: '2026-12-17', today: '2026-12-17' })).toBe('Контакт сегодня');
    });

    it('просроченный контакт и пустая дата видны', () => {
        expect(reason({ contact: '2026-12-10' })).toBe('Контакт просрочен с 10.12.2026');
        expect(reason({ contact: null })).toBe('Отложен без даты контакта');
    });

    it('клиент выбирает сейчас — держим (54051, 900455)', () => {
        expect(reason({ contact: '2026-12-22', control: { choosing_now: true } })).toBe('Клиент выбирает сейчас');
    });

    it('день звонка согласован — выбор клиента раньше не держит (900735, 900872)', () => {
        expect(reason({ contact: '2027-02-11', control: { choosing_now: true, agreed_quote: 'созвон в середине февраля', agreed_said_on: '2026-12-11' } })).toBeNull();
    });

    it('клиент написал, а ответа нет — держим (900455)', () => {
        expect(reason({ contact: '2027-01-26', control: { unanswered_letter: '2026-12-15' } })).toBe('Клиент написал 15.12.2026 и ждёт ответа');
    });

    it('договорились раньше, чем стоит дата (47254)', () => {
        const twoWeeks = { agreed_quote: 'давайте через две недели', agreed_said_on: '2026-11-30', agreed_after_days: 14 };
        expect(reason({ contact: '2027-01-14', control: twoWeeks })).toBe(
            'Договорились связаться 14.12.2026, а контакт стоит 14.01.2027',
        );
        expect(lateAgainstAgreement('2026-12-18', twoWeeks)).toBeNull();
        expect(lateAgainstAgreement('2026-12-18', { agreed_on: '2026-12-01' })).toBeNull();
        expect(agreedContact({ agreed_quote: 'в январе', agreed_said_on: '2026-12-11', agreed_on: '2027-01-01' })).toBe('2027-01-31');
        expect(agreedContact({ agreed_quote: 'набрать в 1м квартале', agreed_said_on: '2026-11-16', agreed_on: '2027-01-01' })).toBe('2027-03-31');
    });

    it('поздняя дата не оставляет времени на изготовление (49908)', () => {
        const control = { need_by: '2027-03-31' };
        expect(reason({ contact: '2027-01-21', days: 80, control })).toBe('Контакт поздно: нужно к 31.03.2027, изготовление 80 дн.');
        expect(reason({ contact: '2026-12-28', days: 80, control })).toBeNull();
    });

    it('закупку перенесли — прежний срок клиента не в счёт (54267)', () => {
        const control = { need_by: '2026-12-31', agreed_quote: 'созвон в первом квартале 27-го', agreed_said_on: '2026-11-27', agreed_on: '2027-01-01' };
        expect(reason({ contact: '2027-03-17', days: 40, control })).toBeNull();
    });

    it('счёт — всегда, мелкая сделка без счёта — никогда', () => {
        expect(reason({ invoice: true, big: false, postponed: false, contact: '2026-12-24' })).toContain('ждём оплату');
        expect(reason({ big: false, contact: '2026-12-15' })).toBeNull();
    });

    it('рабочий заказ остаётся, а с далёкой датой ждёт её (900749, 900872)', () => {
        expect(reason({ postponed: false, contact: '2026-12-16' })).toBe('Крупная сделка');
        expect(reason({ postponed: false, contact: '2027-01-15' })).toBeNull();
    });
});

describe('телефоны клиента', () => {
    it('одинаковые номера узнаёт по цифрам, а не по написанию', () => {
        expect(phoneRemark('+7 (495) 000-11-22', '84950001122')).toBe('Оба номера телефона одинаковые');
        expect(phoneRemark('+74950001122', '')).toBe('Только один номер телефона');
        expect(phoneRemark('+74950001122', '+79170000000')).toBeNull();
        expect(phoneRemark(null, undefined)).toBe('Нет телефона клиента');
    });
});
