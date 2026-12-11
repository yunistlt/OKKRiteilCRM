'use client';

/**
 * «Связаться с клиентом» — звонок, письмо и итог контакта прямо из карточки
 * клиента.
 *
 * Андрей 11.12.2026: план дня ведёт задачу «развитие клиента» в карточку
 * клиента, а позвонить и написать можно было только из заказа — менеджер был в
 * ловушке. Звонок и письмо отсюда привязываются к КЛИЕНТУ, не к заказу.
 * Задача развития закрывается, когда за день есть звонок (разговор состоялся)
 * или письмо И итог: комментарий и дата следующего контакта.
 */
import { useRef, useState } from 'react';
import { Mail, Phone, Loader, Check } from 'lucide-react';
import { useAuth } from '@/components/auth/AuthProvider';
import { FormError } from '@/components/ui/FormError';

export type ContactPhone = { value: string; label: string };
export type ContactEmail = { value: string; label: string };
export type ContactLogEvent = {
    at: string;
    kind: 'call' | 'letter' | 'note';
    text: string;
    by: string | null;
    nextContactAt?: string | null;
    answered?: boolean;
};

const KIND_LABEL: Record<ContactLogEvent['kind'], string> = {
    call: 'Звонок',
    letter: 'Письмо',
    note: 'Итог',
};

const VISIBLE = 3;

const ruDate = (iso: string) => String(iso).slice(0, 10).split('-').reverse().join('.');
const ruDateTime = (iso: string) =>
    new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Завтра по часам браузера — самая ранняя дата следующего контакта. */
function tomorrow(): string {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function CallButton({ phone, clientId, managerId, onDone }: {
    phone: ContactPhone;
    clientId: string;
    managerId: number | null;
    onDone: (note: string) => void;
}) {
    const [busy, setBusy] = useState(false);
    const digits = phone.value.replace(/\D/g, '');

    const call = async () => {
        setBusy(true);
        try {
            const res = await fetch('/api/calls/initiate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phoneNumber: phone.value.trim(), managerId, clientId }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok || !data?.success) throw new Error(data?.error || 'Звонок не пошёл');
            onDone(data.mock
                ? 'Демо-режим: звонок не совершён, ключи телефонии не заданы.'
                : `Звоним на ${phone.value} — поднимите трубку софтфона. Звонок привязан к клиенту.`);
        } catch (e: any) {
            onDone(e?.message || 'Звонок не пошёл');
        } finally {
            setBusy(false);
        }
    };

    return (
        <button
            type="button"
            onClick={call}
            disabled={busy || !managerId || digits.length < 6}
            title={!managerId ? 'Ваша учётная запись не связана с менеджером — звонить нечем' : `Позвонить на ${phone.value} · ${phone.label}`}
            className="flex max-w-full items-center gap-1 border border-gray-300 px-1.5 py-0.5 hover:border-gray-900 hover:bg-gray-900 hover:text-white disabled:opacity-30"
        >
            {busy ? <Loader size={11} className="shrink-0 animate-spin" /> : <Phone size={11} className="shrink-0" />}
            <span className="font-semibold tabular-nums">{phone.value}</span>
            <span className="truncate text-[10px] opacity-60">{phone.label}</span>
        </button>
    );
}

function MoreToggle({ open, hidden, onClick }: { open: boolean; hidden: number; onClick: () => void }) {
    return (
        <button type="button" onClick={onClick} className="px-1.5 py-0.5 text-[11px] font-semibold text-blue-700 hover:underline">
            {open ? 'свернуть' : `ещё ${hidden}`}
        </button>
    );
}

export default function ClientContactPanel({
    clientId,
    clientName,
    phones,
    emails,
    log,
    onChanged,
}: {
    clientId: string;
    clientName: string;
    phones: ContactPhone[];
    emails: ContactEmail[];
    log: ContactLogEvent[];
    onChanged: () => void;
}) {
    const { user } = useAuth();
    const managerId = user?.retail_crm_manager_id ?? null;

    const [callNote, setCallNote] = useState<string | null>(null);
    // Сверху три — самые живые (порядок задаёт карточка), остальные под «ещё N».
    const [allPhones, setAllPhones] = useState(false);
    const [allEmails, setAllEmails] = useState(false);
    const shownPhones = allPhones ? phones : phones.slice(0, VISIBLE);
    const shownEmails = allEmails ? emails : emails.slice(0, VISIBLE);

    // Письмо
    const [letterOpen, setLetterOpen] = useState(false);
    const [to, setTo] = useState('');
    const [subject, setSubject] = useState('');
    const [text, setText] = useState('');
    const [sending, setSending] = useState(false);
    const [letterNote, setLetterNote] = useState<string | null>(null);
    const [letterError, setLetterError] = useState<string | null>(null);
    // Ключ письма: повторное нажатие «Отправить» не шлёт второе письмо.
    const letterKey = useRef<string>('');

    // Итог контакта
    const [comment, setComment] = useState('');
    const [nextDate, setNextDate] = useState('');
    const [saving, setSaving] = useState(false);
    const [noteMsg, setNoteMsg] = useState<string | null>(null);
    const [noteError, setNoteError] = useState<string | null>(null);

    const openLetter = (address: string) => {
        setTo(address);
        setLetterOpen(true);
        setLetterNote(null);
        setLetterError(null);
        letterKey.current = `client-${clientId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    };

    const sendLetter = async () => {
        setSending(true);
        setLetterError(null);
        try {
            const res = await fetch(`/api/clients/${clientId}/mail`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ to, subject, text, clientKey: letterKey.current }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Письмо не ушло');
            setLetterOpen(false);
            setSubject('');
            setText('');
            setLetterNote(`Письмо на ${to} отправлено и привязано к клиенту.`);
            onChanged();
        } catch (e: any) {
            setLetterError(e?.message || 'Письмо не ушло');
        } finally {
            setSending(false);
        }
    };

    const saveNote = async () => {
        setSaving(true);
        setNoteError(null);
        setNoteMsg(null);
        try {
            const res = await fetch(`/api/clients/${clientId}/contact-note`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ comment, nextContactAt: nextDate }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Итог не сохранился');
            setComment('');
            setNextDate('');
            setNoteMsg(`Итог записан. Следующий контакт — ${ruDate(nextDate)}.`);
            onChanged();
        } catch (e: any) {
            setNoteError(e?.message || 'Итог не сохранился');
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="mb-3 border border-gray-200 bg-white text-xs">
            <div
                className="flex items-baseline gap-2 border-b border-gray-200 bg-gray-100 px-3 py-1"
                title="Звонок и письмо отсюда привязываются к клиенту, а не к заказу. Задача «развитие клиента» закроется, когда будет звонок или письмо и итог — комментарий и дата следующего контакта."
            >
                <span className="font-bold uppercase tracking-wide text-gray-700">Связаться с клиентом</span>
                <span className="truncate text-[11px] text-gray-500">звонок или письмо + итог закрывают задачу развития</span>
            </div>

            <div className="grid grid-cols-1 gap-px bg-gray-200 lg:grid-cols-3">
                {/* Позвонить */}
                <div className="bg-white px-3 py-2">
                    <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-gray-500">Позвонить</div>
                    {phones.length === 0 && (
                        <div className="text-gray-500">Телефонов нет — добавьте номер в «Телефоны компании» или контактному лицу.</div>
                    )}
                    {phones.length > 0 && (
                        <div className="flex max-h-[76px] flex-wrap gap-1 overflow-auto">
                            {shownPhones.map((p) => (
                                <CallButton key={`${p.value}-${p.label}`} phone={p} clientId={clientId} managerId={managerId} onDone={(note) => { setCallNote(note); onChanged(); }} />
                            ))}
                            {phones.length > VISIBLE && (
                                <MoreToggle open={allPhones} hidden={phones.length - VISIBLE} onClick={() => setAllPhones(!allPhones)} />
                            )}
                        </div>
                    )}
                    {!managerId && phones.length > 0 && (
                        <div className="mt-1 text-[11px] text-red-700">Ваша учётная запись не связана с менеджером — звонить нечем. Скажите администратору.</div>
                    )}
                    {callNote && <div className="mt-2 text-[11px] text-gray-700">{callNote}</div>}
                </div>

                {/* Написать письмо */}
                <div className="bg-white px-3 py-2">
                    <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-gray-500">Написать письмо</div>
                    {!letterOpen && (
                        <>
                            {emails.length === 0 && (
                                <div className="mb-1 text-gray-500">Почты в карточке нет — впишите адрес сами.</div>
                            )}
                            {emails.length > 0 && (
                                <div className="flex max-h-[76px] flex-wrap gap-1 overflow-auto">
                                    {shownEmails.map((e) => (
                                        <button
                                            key={`${e.value}-${e.label}`}
                                            type="button"
                                            onClick={() => openLetter(e.value)}
                                            title={`Написать на ${e.value} · ${e.label}`}
                                            className="flex max-w-full items-center gap-1 border border-gray-300 px-1.5 py-0.5 hover:border-gray-900 hover:bg-gray-900 hover:text-white"
                                        >
                                            <Mail size={11} className="shrink-0" />
                                            <span className="truncate font-semibold">{e.value}</span>
                                            <span className="truncate text-[10px] opacity-60">{e.label}</span>
                                        </button>
                                    ))}
                                    {emails.length > VISIBLE && (
                                        <MoreToggle open={allEmails} hidden={emails.length - VISIBLE} onClick={() => setAllEmails(!allEmails)} />
                                    )}
                                </div>
                            )}
                            {emails.length === 0 && (
                                <button
                                    type="button"
                                    onClick={() => openLetter('')}
                                    className="mt-1 flex items-center gap-1 border border-gray-900 px-2 py-1.5 text-[10px] font-black uppercase tracking-widest text-gray-900 hover:bg-gray-900 hover:text-white"
                                >
                                    <Mail size={12} /> Новое письмо
                                </button>
                            )}
                        </>
                    )}
                    {letterOpen && (
                        <div className="space-y-1.5">
                            <label className="block">
                                <span className="text-[11px] text-gray-500">Кому</span>
                                <input value={to} onChange={(e) => setTo(e.target.value)} className="w-full border border-gray-300 px-2 py-1" placeholder="почта клиента" />
                            </label>
                            <label className="block">
                                <span className="text-[11px] text-gray-500">Тема</span>
                                <input value={subject} onChange={(e) => setSubject(e.target.value)} className="w-full border border-gray-300 px-2 py-1" placeholder={`Для ${clientName}`} />
                            </label>
                            <label className="block">
                                <span className="text-[11px] text-gray-500">Текст</span>
                                <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} className="w-full border border-gray-300 px-2 py-1" />
                            </label>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={sendLetter}
                                    disabled={sending || !to.trim() || !subject.trim() || !text.trim()}
                                    className="bg-gray-900 px-3 py-1.5 text-[10px] font-black uppercase tracking-widest text-white hover:bg-blue-600 disabled:opacity-30"
                                >
                                    {sending ? 'Отправляем…' : 'Отправить'}
                                </button>
                                <button type="button" onClick={() => setLetterOpen(false)} className="text-[11px] font-semibold text-gray-500 hover:underline">
                                    Отменить
                                </button>
                            </div>
                            {letterError && <FormError>{letterError}</FormError>}
                        </div>
                    )}
                    {letterNote && <div className="mt-2 text-[11px] text-gray-700">{letterNote}</div>}
                </div>

                {/* Итог контакта */}
                <div className="bg-white px-3 py-2">
                    <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-gray-500">Итог контакта</div>
                    <textarea
                        value={comment}
                        onChange={(e) => setComment(e.target.value)}
                        rows={2}
                        placeholder="Чем закончился разговор"
                        aria-label="Комментарий — чем закончился разговор"
                        className="w-full border border-gray-300 px-2 py-1"
                    />
                    <div className="mt-1 flex items-center gap-1">
                        <input
                            type="date"
                            min={tomorrow()}
                            value={nextDate}
                            onChange={(e) => setNextDate(e.target.value)}
                            title="Дата следующего контакта"
                            aria-label="Дата следующего контакта"
                            className="min-w-0 flex-1 border border-gray-300 px-2 py-1"
                        />
                        <button
                            type="button"
                            onClick={saveNote}
                            disabled={saving || !comment.trim() || !nextDate}
                            className="shrink-0 bg-gray-900 px-3 py-1.5 text-[10px] font-black uppercase tracking-widest text-white hover:bg-blue-600 disabled:opacity-30"
                        >
                            {saving ? 'Сохраняем…' : 'Записать итог'}
                        </button>
                    </div>
                    {noteMsg && <div className="mt-2 flex items-center gap-1 text-[11px] text-green-800"><Check size={12} /> {noteMsg}</div>}
                    {noteError && <FormError>{noteError}</FormError>}
                </div>
            </div>

            {log.length > 0 && (
                <div className="border-t border-gray-200">
                    <div className="bg-gray-50 px-3 py-1 text-[11px] font-bold uppercase tracking-wide text-gray-500">Контакты из карточки</div>
                    <div className="max-h-20 overflow-auto">
                        {log.map((event, index) => (
                            <div key={`${event.at}-${index}`} className="flex gap-3 border-b border-gray-100 px-3 py-1">
                                <span className="w-28 shrink-0 tabular-nums text-gray-500">{ruDateTime(event.at)}</span>
                                <span className="w-14 shrink-0 font-semibold text-gray-700">{KIND_LABEL[event.kind]}</span>
                                <span className="min-w-0 flex-1 text-gray-900">
                                    {event.text}
                                    {event.kind === 'note' && event.nextContactAt && (
                                        <span className="text-gray-500"> · следующий контакт {ruDate(event.nextContactAt)}</span>
                                    )}
                                </span>
                                {event.by && <span className="shrink-0 text-gray-500">{event.by}</span>}
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
