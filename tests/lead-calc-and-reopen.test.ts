import { describe, expect, it } from 'vitest';
import { calcGreeting, calcProductTitle, calcSpecMessage, cleanCalcPrice, cleanCalcSpecs, withUnit } from '@/lib/leads/calc-lead';
import { shouldReopenSessionForLead } from '@/lib/leads/reopen-session';

describe('заявка «расчёт» из конфигуратора', () => {
    it('не дублирует единицы, если конфигуратор прислал их сам', () => {
        expect(withUnit('50 л', 'л')).toBe('50 л');
        expect(withUnit('1100 °C', '°C')).toBe('1100 °C');
        expect(withUnit('30…150 °C', '°C')).toBe('30…150 °C');
        expect(withUnit('50', 'л')).toBe('50 л');
        expect(withUnit(undefined, 'л')).toBe('');
    });

    it('муфельная печь: название раздела вместо зашитого «СНОЛЭКС», цена как раньше', () => {
        const specs = cleanCalcSpecs({ category_id: 1552, category_name: 'Печи с выкатным подом СНОПЭКС-ВП', volume: '1000 л', temp: '1100 °C', drive: 'Электромеханический привод пода' });
        const text = calcGreeting(specs, 1370000);
        expect(text).toContain('Печи с выкатным подом СНОПЭКС-ВП (1100 °C, 1000 л)');
        expect(text).toMatch(/1.370.000 руб\. с учётом НДС/);
        expect(text).not.toContain('°C °C');
        expect(text).not.toContain('л л');
        expect(text).not.toContain('()');
    });

    it('лабораторный шкаф без цены: модель и «рассчитаем», без пустой цены', () => {
        const specs = cleanCalcSpecs({ category_id: 1580, category_name: 'Термостаты суховоздушные лабораторные', model: 'Термостат суховоздушный ТС 30/150-120', volume: '117 л', temp: '30…150 °C' });
        const text = calcGreeting(specs, 0);
        expect(text).toContain('Термостат суховоздушный ТС 30/150-120 (30…150 °C, 117 л)');
        expect(text).toContain('цену рассчитаем под вашу комплектацию');
        expect(text).not.toContain('СНОЛЭКС');
        expect(calcProductTitle(specs)).toBe('Термостат суховоздушный ТС 30/150-120 (30…150 °C, 117 л)');
    });

    it('пустая спецификация не ломает ответ', () => {
        const text = calcGreeting(cleanCalcSpecs(undefined), 98000);
        expect(text).toContain('Оборудование из конфигуратора');
        expect(text).not.toContain('()');
    });

    it('чистит присланное из браузера: только простые значения, длина и число полей ограничены', () => {
        const many: Record<string, unknown> = {};
        for (let i = 0; i < 60; i++) many['k' + i] = 'v';
        expect(Object.keys(cleanCalcSpecs(many)).length).toBe(24);
        const specs = cleanCalcSpecs({ model: ' ШС   50/250-80 ', nested: { a: 1 }, 'плохой ключ': 'x', arr: [1], long: 'я'.repeat(1000), empty: '  ' });
        expect(specs).toEqual({ model: 'ШС 50/250-80', long: 'я'.repeat(300) });
        expect(cleanCalcPrice('100')).toBe(0);
        expect(cleanCalcPrice(-5)).toBe(0);
        expect(cleanCalcPrice(Number.NaN)).toBe(0);
        expect(cleanCalcPrice(215460.4)).toBe(215460);
    });

    it('сообщение менеджеру содержит всю конфигурацию с подписями', () => {
        const msg = calcSpecMessage(cleanCalcSpecs({ category_id: 1531, model: 'ШС 50/250-80', chamber_size: '450×400×450 мм', custom_field: 'да' }), 0);
        expect(msg).toContain('Заявка из конфигуратора сайта.');
        expect(msg).toContain('Модель: ШС 50/250-80');
        expect(msg).toContain('Камера: 450×400×450 мм');
        expect(msg).toContain('custom_field: да');
        expect(msg).not.toContain('category_id');
        expect(msg).not.toContain('Ориентировочная цена');
    });
});

describe('вернувшийся посетитель оставил контакты', () => {
    it('закрытую «тихую» сессию без контактов открываем заново', () => {
        expect(shouldReopenSessionForLead({ is_lead_created: true, has_contacts: false, crm_order_id: null, crm_order_number: null, utm_campaign: null })).toBe(true);
    });
    it('заказ уже есть — не открываем', () => {
        expect(shouldReopenSessionForLead({ is_lead_created: true, has_contacts: false, crm_order_id: 900844 })).toBe(false);
        expect(shouldReopenSessionForLead({ is_lead_created: true, has_contacts: false, crm_order_number: '53253' })).toBe(false);
    });
    it('сессию, которую может обрабатывать крон, не трогаем', () => {
        expect(shouldReopenSessionForLead({ is_lead_created: true, has_contacts: true })).toBe(false);
        expect(shouldReopenSessionForLead({ is_lead_created: true, has_contacts: false, utm_campaign: 'order_53253' })).toBe(false);
    });
    it('открытая сессия и пустой ввод — ничего не делаем', () => {
        expect(shouldReopenSessionForLead({ is_lead_created: false, has_contacts: false })).toBe(false);
        expect(shouldReopenSessionForLead(null)).toBe(false);
    });
});
