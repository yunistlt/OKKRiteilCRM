import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { priorityStatus } from '@/lib/okk/priority-status';

const talk = { duration_sec: 60, transcript: 'разговор' };
const miss = { duration_sec: 5, transcript: null };
const now = new Date('2026-12-24T10:00:00Z'); // 13:00 МСК
const base = { calls: [], hasEmail: false, contactDate: null, now };

describe('Ключевой заказ: состояние за сегодня', () => {
    it('разговор закрывает заказ, даже если срок прошёл', () => {
        expect(priorityStatus({ ...base, calls: [talk], contactDate: '2026-12-20' })).toBe('success');
    });
    it('три недозвона требуют письма, письмо закрывает', () => {
        expect(priorityStatus({ ...base, calls: [miss, miss, miss] })).toBe('fallback_required');
        expect(priorityStatus({ ...base, calls: [miss, miss, miss], hasEmail: true })).toBe('success');
    });
    it('срок — 14:00 по Москве, а не по часам сервера', () => {
        expect(priorityStatus({ ...base, contactDate: '2026-12-24' })).toBe('in_progress');
        expect(priorityStatus({ ...base, contactDate: '2026-12-24', now: new Date('2026-12-24T11:01:00Z') })).toBe('overdue');
    });
    it('экран не ходит в RetailCRM', () => {
        for (const f of ['app/api/okk/priority/route.ts', 'lib/okk/priority-orders.ts']) {
            expect(fs.readFileSync(f, 'utf8')).not.toMatch(/RETAILCRM_|api\/v5/);
        }
    });
});
