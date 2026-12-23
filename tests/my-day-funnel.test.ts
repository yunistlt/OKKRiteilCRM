/**
 * Воронка «Моего дня»: счета, выставленные в прошлом месяце, пропадали
 * (жалоба владельца 23.12.2026 — у Ирины два счёта на оплате, этапа нет).
 */
import { describe, it, expect } from 'vitest';
import { buildFunnel, currentStageIds } from '@/lib/analytics/my-day';
import type { StatusDirectoryRow } from '@/lib/own-crm/status-code';

const status = (code: string, groupOrdering: number, isWorking: boolean, over: Partial<StatusDirectoryRow> = {}): StatusDirectoryRow => ({
    code, name: code, active: true, isWorking, color: '#000', groupId: `g${groupOrdering}`, groupName: `Этап ${groupOrdering}`,
    groupOrdering, normDays: null, ordering: 1, externalCode: null, ...over,
});

const STATUSES = [
    status('cancel', 120, false),
    status('new', 1, true),
    status('invoice', 3, true, { externalCode: 'invoice-old' }),
    status('production', 4, false),
    status('tender', 5, true),
    status('shipped', 40, false),
];

describe('воронка «Моего дня»', () => {
    it('производство между рабочими этапами — тоже текущее, отгрузка и отмена — нет', () => {
        expect([...currentStageIds(STATUSES)].sort()).toEqual(['g1', 'g3', 'g4', 'g5']);
    });

    it('отключённый статус с отметкой «рабочий» этап рабочим не делает', () => {
        const rows = [...STATUSES, status('old', 170, true, { active: false })];
        expect(currentStageIds(rows).has('g120')).toBe(false);
    });

    it('без рабочих статусов текущих этапов нет', () => {
        expect(currentStageIds([status('cancel', 120, false)]).size).toBe(0);
    });

    it('складывает по этапам в порядке доски и узнаёт старый код статуса', () => {
        const funnel = buildFunnel(
            [
                { status: 'cancel', totalsumm: 5 },
                { status: 'invoice', totalsumm: '130000' },
                { status: 'invoice-old', totalsumm: 146952 },
                { status: 'unknown', totalsumm: 1 },
            ],
            STATUSES,
        );
        expect(funnel.map((s) => [s.name, s.count, s.amount, s.current])).toEqual([
            ['Этап 3', 2, 276952, true],
            ['Этап 120', 1, 5, false],
        ]);
    });
});
