import { describe, expect, it } from 'vitest';
import { failureStreak, ownPhoneFailure, ownPhoneText } from '@/lib/calls/own-phone';
import { wrongPhonesFrom } from '@/lib/own-crm/wrong-phone';

/** Случаи — настоящие звонки 15.12.2026, добавочный 143 (номера клиентов изменены). */
const call = (cause: string, dest = '12037*143', duration = 0) => ({
    callback: { src_num: ['143'], dst_num: '+79000000000' },
    duration,
    cdr: [{ application: 'callback', dest_number: dest, hangup_cause: cause, duration: 0 }],
});

describe('телефон менеджера не принял звонок', () => {
    it('занят, не ответил, не в сети — клиенту не звонили', () => {
        expect(ownPhoneFailure(call('USER_BUSY'))).toBe('busy');
        expect(ownPhoneFailure(call('NO_ANSWER'))).toBe('no_answer');
        expect(ownPhoneFailure(call('UNALLOCATED_NUMBER'))).toBe('offline');
    });
    it('занят клиент — это звонок клиенту, а не отказ своего телефона', () => {
        expect(ownPhoneFailure(call('USER_BUSY', '+79000000000', 8))).toBeNull();
        expect(ownPhoneFailure(call('CALL_REJECTED', '+79000000000', 18))).toBeNull();
    });
    it('обычный входящий и пустой ответ сюда не попадают', () => {
        expect(ownPhoneFailure({ cdr: [{ dest_number: '12037*143', hangup_cause: 'NO_ANSWER', duration: 0 }] })).toBeNull();
        expect(ownPhoneFailure({ callback: {}, status: 'initiated' })).toBeNull();
    });
    it('текст говорит, что проверить', () => {
        expect(ownPhoneText('offline', '143')).toContain('Откройте Linphone');
        expect(ownPhoneText('busy', '143')).toContain('клиенту не звонили');
    });
    it('подряд считаем до первой удачи', () => {
        const f = { failed: true }, ok = { failed: false };
        expect(failureStreak([f, f, f])).toBe(3);
        expect(failureStreak([f, ok, f, f])).toBe(1);
        expect(failureStreak([ok, f, f, f])).toBe(0);
        expect(failureStreak([])).toBe(0);
    });
});

describe('не тот номер', () => {
    it('решает последняя запись по номеру, в любом написании', () => {
        expect(wrongPhonesFrom([
            { old_value: null, new_value: '+7 900 111-22-33' },
            { old_value: '89002223344', new_value: null },
            { old_value: null, new_value: '+79002223344' },
        ])).toEqual(['9001112233']);
    });
});
