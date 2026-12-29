/**
 * Состояние ключевого заказа за сегодня для экрана «Эффективность».
 *
 * Разговор состоялся — «Успешно». Три звонка без разговора — нужно письмо; письмо
 * ушло — тоже «Успешно». Не сделано к 14:00 МСК дня контакта — «Просрочено».
 */
export type PriorityStatus = 'success' | 'in_progress' | 'fallback_required' | 'overdue';

export type PriorityCall = { duration_sec: number | null; transcript: string | null };

const DIALOGUE_SECONDS = 15;
const CALLS_BEFORE_EMAIL = 3;

export function hasDialogue(calls: PriorityCall[]): boolean {
    return calls.some((c) => Number(c.duration_sec ?? 0) > DIALOGUE_SECONDS && Boolean(c.transcript));
}

export function priorityStatus(input: {
    calls: PriorityCall[];
    hasEmail: boolean;
    /** Дата следующего контакта, ГГГГ-ММ-ДД. */
    contactDate: string | null;
    now: Date;
}): PriorityStatus {
    if (hasDialogue(input.calls)) return 'success';
    const needEmail = input.calls.length >= CALLS_BEFORE_EMAIL;
    if (needEmail && input.hasEmail) return 'success';

    if (input.contactDate) {
        const deadline = new Date(`${input.contactDate.slice(0, 10)}T14:00:00+03:00`);
        if (input.now > deadline) return 'overdue';
    }
    return needEmail ? 'fallback_required' : 'in_progress';
}
