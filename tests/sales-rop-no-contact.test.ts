import { describe, expect, it } from 'vitest';
import { isNoContact, parseNoContact } from '@/lib/sales-rop/no-contact';

const miss = (day: string) => ({ day, answered: false, outgoing: true });
const talk = (day: string) => ({ day, answered: true, outgoing: true });

describe('клиент не выходит на связь', () => {
    it('три разных дня без ответа — да', () => {
        expect(isNoContact([miss('2026-12-01'), miss('2026-12-03'), miss('2026-12-05')])).toEqual(['2026-12-01', '2026-12-03', '2026-12-05']);
    });
    it('три недозвона в один день — нет', () => {
        expect(isNoContact([miss('2026-12-01'), miss('2026-12-01'), miss('2026-12-01')])).toBeNull();
    });
    it('был разговор после — нет', () => {
        expect(isNoContact([miss('2026-12-01'), miss('2026-12-03'), miss('2026-12-05'), talk('2026-12-04')])).toBeNull();
    });
    it('разговор до серии недозвонов не мешает', () => {
        expect(isNoContact([talk('2026-11-20'), miss('2026-12-01'), miss('2026-12-03'), miss('2026-12-05')])).not.toBeNull();
    });
});

describe('решение РОПа из ответа модели', () => {
    it('строка вырезается из текста и разбирается', () => {
        const r = parseNoContact('Разбор дня.\nНЕ НА СВЯЗИ: [{"заказ":"53121","решение":"перенос","дней":45,"почему":"не берут"}]\nОТКАЗЫ: []');
        expect(r.text).toBe('Разбор дня.\nОТКАЗЫ: []');
        expect(r.decisions).toEqual([{ orderNumber: '53121', action: 'postpone', days: 45, why: 'не берут' }]);
    });
    it('срок в пределах 7–180', () => {
        expect(parseNoContact('НЕ НА СВЯЗИ: [{"заказ":"1","решение":"перенос","дней":900}]').decisions[0].days).toBe(180);
    });
});
