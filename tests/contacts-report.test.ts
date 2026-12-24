import { describe, expect, it } from 'vitest';
import { buildContactsReport } from '@/lib/analytics/contacts-report';

describe('Детальный отчёт: разговоры и письма', () => {
    it('считает по менеджеру, заказ с разговором и письмом — один раз', () => {
        const rows = buildContactsReport({
            roster: [{ id: 1, name: 'А' }, { id: 2, name: 'Б' }],
            talks: [
                { callId: 'aa', managerId: 1, seconds: 40 },
                { callId: 'bb', managerId: 1, seconds: 50 },
                { callId: 'cc', managerId: 9, seconds: 600 },
            ],
            orderOfCall: new Map([['AA', '100'], ['CC', '300']]),
            letters: new Map([[1, [{ orderNumber: '100' }, { orderNumber: '200' }, { orderNumber: null }]]]),
        });
        expect(rows).toEqual([
            { managerId: 1, name: 'А', talks: 2, minutes: 2, letters: 3, orders: 2 },
            { managerId: 2, name: 'Б', talks: 0, minutes: 0, letters: 0, orders: 0 },
        ]);
    });
});
