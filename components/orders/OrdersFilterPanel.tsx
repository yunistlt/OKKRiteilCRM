'use client';

import { useEffect, useRef, useState } from 'react';
import ViewSettingsModal from './ViewSettingsModal';
import { EMPTY_FILTER, isFilterEmpty, type OrdersFilter } from '@/lib/orders-filter';
import { FILTER_FIELDS, DEFAULT_FILTER_FIELDS, normalizeSelection } from '@/lib/orders-view';
import { fetchViewRegistry } from '@/lib/orders-view-registry';
import RelativeDateInput from './RelativeDateInput';
import ClearFiltersButton from '@/components/ui/ClearFiltersButton';
import { fetchJsonRetry } from '@/lib/fetch-json';

interface Option { value: string; label: string }

interface OrdersFilterPanelProps {
    value: OrdersFilter;
    managers: Option[];
    statuses: Option[];
    onApply: (filter: OrdersFilter) => void;
    /** Набранный, но ещё не применённый фильтр — чтобы выбор статуса применил и его. */
    onDraftChange?: (filter: OrdersFilter) => void;
    /** Развёрнут ли фильтр. Запоминается за человеком списком заказов. */
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}

interface Preset { id: string; name: string; filters: Partial<OrdersFilter>; owner_user_id: string | null }

/**
 * Панель фильтров списка заказов — повторяет экран «Заказы» RetailCRM: те же поля,
 * тот же порядок, полоса сохранённых фильтров справа и шестерёнка выбора полей.
 */
export default function OrdersFilterPanel({ value, managers, statuses, onApply, onDraftChange, open: openProp, onOpenChange }: OrdersFilterPanelProps) {
    /**
     * Свёрнут фильтр или нет — личная настройка человека, а не состояние
     * страницы: она переживает обновление (жалоба владельца 05.10.2026 —
     * «при каждом обновлении слетают все настройки интерфейса»). Хранит её
     * список заказов вместе с колонками и ширинами, здесь она только
     * показывается.
     */
    const open = openProp ?? true;
    const setOpen = (next: boolean | ((prev: boolean) => boolean)) => {
        onOpenChange?.(typeof next === 'function' ? (next as (prev: boolean) => boolean)(open) : next);
    };
    const [draft, setDraft] = useState<OrdersFilter>(value);
    const [options, setOptions] = useState<{ categories: Option[]; sferas: Option[] }>({ categories: [], sferas: [] });
    const [presets, setPresets] = useState<Preset[]>([]);
    const [fields, setFields] = useState<string[]>(DEFAULT_FILTER_FIELDS);
    const [fieldsOpen, setFieldsOpen] = useState(false);
    /** Реестр полей доехал. Пока нет — выбор полей не сохраняем, чтобы не урезать его. */
    const [registryLoaded, setRegistryLoaded] = useState(false);
    /**
     * Реестр полей фильтра приходит с сервера: к постоянным добавлены поля
     * карточки заказа (решение владельца 05.10.2026).
     */
    const [registry, setRegistry] = useState(FILTER_FIELDS);
    const registryRef = useRef(FILTER_FIELDS);

    /**
     * Фильтр, пришедший снаружи, вливаем в набранный, а не затираем им.
     *
     * Статусы человек выбирает в левой колонке, и это сразу меняет фильтр
     * страницы. Раньше в этот момент панель переписывалась целиком, и
     * набранные, но ещё не применённые менеджер с датой следующего контакта
     * пропадали — список показывал заказы всех менеджеров, а поля стояли
     * пустые (доработка №28, Ирина Гордеева, 21.10.2026). Берём снаружи
     * только то, что там действительно поменялось.
     */
    const appliedRef = useRef<OrdersFilter>(value);
    const draftRef = useRef<OrdersFilter>(value);
    draftRef.current = draft;
    useEffect(() => {
        const merged: OrdersFilter = { ...draftRef.current };
        for (const key of Object.keys(value) as Array<keyof OrdersFilter>) {
            const next = JSON.stringify(value[key] ?? null);
            const prev = JSON.stringify(appliedRef.current[key] ?? null);
            if (next !== prev) (merged as any)[key] = value[key];
        }
        appliedRef.current = value;
        setDraft(merged);
        onDraftChange?.(merged);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [value]);

    useEffect(() => {
        // Значения для выпадающих списков — с повтором: без него один сбой
        // оставлял «Сферу деятельности» пустой до перезагрузки страницы.
        fetchJsonRetry('/api/okk/filter-options')
            .then((d: any) => setOptions({ categories: d.categories || [], sferas: d.sferas || [] }))
            .catch(() => undefined);

        // Сначала реестр, потом выбор: сохранённое поле карточки иначе
        // выкинулось бы как неизвестное.
        (async () => {
            const list = await fetchViewRegistry<typeof FILTER_FIELDS[number]>('filters');
            if (list) {
                registryRef.current = list;
                setRegistry(list);
                setRegistryLoaded(true);
            }

            try {
                const res = await fetch('/api/settings/view?viewKey=orders.filters');
                const data = await res.json();
                const saved = data.settings?.items;
                /**
                 * Реестр не пришёл — выбор НЕ урезаем: показываем то, что
                 * знаем, а сохранённые ключи держим целиком, иначе поля
                 * карточки исчезли бы (доработка №38, 22.10.2026).
                 */
                setFields(list
                    ? normalizeSelection(saved, list, DEFAULT_FILTER_FIELDS)
                    : (Array.isArray(saved) && saved.length ? saved as string[] : DEFAULT_FILTER_FIELDS));
            } catch {
                // Выбор не пришёл — остаются поля по умолчанию.
            }
        })();

        loadPresets();
    }, []);

    const loadPresets = () => {
        fetch('/api/okk/filter-presets')
            .then((r) => r.json())
            .then((d) => setPresets(d.presets || []))
            .catch(() => undefined);
    };

    const saveFields = async (next: string[]) => {
        // Реестр не загрузился — сохранять нельзя: запишем урезанный набор.
        if (!registryLoaded) {
            setFieldsOpen(false);
            return;
        }
        setFields(next);
        setFieldsOpen(false);
        await fetch('/api/settings/view', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ viewKey: 'orders.filters', settings: { items: next } }),
        }).catch(() => undefined);
    };

    const set = (patch: Partial<OrdersFilter>) => {
        const next = { ...draft, ...patch };
        setDraft(next);
        // Статусы человек выбирает в левой колонке — там нужен и набранный здесь фильтр.
        onDraftChange?.(next);
    };

    const savePreset = async () => {
        const name = prompt('Название фильтра — например «Заказы на завтра»');
        if (!name?.trim()) return;
        await fetch('/api/okk/filter-presets', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name.trim(), filters: draft, shared: true }),
        }).catch(() => undefined);
        loadPresets();
    };

    const show = (key: string) => fields.includes(key);

    return (
        /* Высоту не режем: прокрутка внутри шапки неудобна, а полей человек
           выбирает столько, сколько ему нужно. Держим плотность — мелкие
           подписи, узкие поля, шесть колонок (решение владельца 01.10.2026). */
        <div className="flex flex-col bg-white px-4 pb-2">
            <button onClick={() => setOpen((v) => !v)} className="mb-1 shrink-0 self-start text-[11px] font-bold uppercase tracking-wide text-blue-700 hover:underline">
                {open ? 'Свернуть фильтр ⌃' : 'Развернуть фильтр ⌄'}
            </button>

            {open && (
                /* Enter в любом поле фильтра = «Применить». Лена Парфёнова
                   05.10.2026: «через интер не ищет, нужно кликать мышью —
                   применить не удобно». */
                <div
                    className="flex flex-col"
                    onKeyDown={(e) => {
                        if (e.key !== 'Enter' || e.shiftKey) return;
                        const el = e.target as HTMLElement;
                        // В списках и многострочных полях Enter свой смысл имеет.
                        if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return;
                        e.preventDefault();
                        onApply(draft);
                    }}
                >
                    <div className="grid gap-x-3 gap-y-1.5 md:grid-cols-4 xl:grid-cols-6 2xl:grid-cols-7">
                        {show('number') && (
                            <Field label="Номер заказа"><Text value={draft.number} onChange={(v) => set({ number: v })} /></Field>
                        )}
                        {show('customer') && (
                            <Field label="Покупатель"><Text value={draft.customer} onChange={(v) => set({ customer: v })} placeholder="ФИО, телефон, email или ИНН" /></Field>
                        )}
                        {show('managers') && (
                            <Field label="Менеджеры"><Multi options={managers} selected={draft.managers} onChange={(v) => set({ managers: v })} /></Field>
                        )}
                        {show('marks') && (
                            <Field label="Пометки">
                                <div className="flex gap-1">
                                    {[{ v: 'vip', l: 'VIP' }, { v: 'bad', l: 'BAD' }].map((m) => (
                                        <button
                                            key={m.v}
                                            onClick={() => set({ marks: draft.marks.includes(m.v) ? draft.marks.filter((x) => x !== m.v) : [...draft.marks, m.v] })}
                                            className={`h-[30px] px-3 text-[11px] font-semibold ${
                                                draft.marks.includes(m.v) ? 'bg-blue-600 text-white' : 'border border-gray-400 text-gray-500 hover:bg-gray-50'
                                            }`}
                                        >
                                            {m.l}
                                        </button>
                                    ))}
                                </div>
                            </Field>
                        )}
                        {show('sum') && (
                            <Field label="Сумма заказа, ₽">
                                <div className="flex items-center gap-1">
                                    <Text value={draft.sumFrom} onChange={(v) => set({ sumFrom: v })} placeholder="от" />
                                    <span className="text-gray-400">—</span>
                                    <Text value={draft.sumTo} onChange={(v) => set({ sumTo: v })} placeholder="до" />
                                </div>
                            </Field>
                        )}
                        {show('statuses') && (
                            <Field label="Статус заказа"><Multi options={statuses} selected={draft.statuses} onChange={(v) => set({ statuses: v })} /></Field>
                        )}
                        {show('categories') && (
                            <Field label="Категория товара*"><Multi options={options.categories} selected={draft.categories} onChange={(v) => set({ categories: v })} /></Field>
                        )}
                        {show('sferas') && (
                            <Field label="Сфера деятельности*"><Multi options={options.sferas} selected={draft.sferas} onChange={(v) => set({ sferas: v })} /></Field>
                        )}
                        {show('control') && (
                            <Field label="КОНТРОЛЬ">
                                <select
                                    value={draft.control}
                                    onChange={(e) => set({ control: e.target.value })}
                                    className="h-[30px] w-full border border-gray-400 bg-white px-2 text-xs text-gray-800 focus:border-blue-500 focus:outline-none"
                                >
                                    <option value="">Любой</option>
                                    <option value="yes">На контроле</option>
                                    <option value="no">Без контроля</option>
                                </select>
                            </Field>
                        )}
                        {show('contragent') && (
                            <Field label="Наименование контрагента"><Text value={draft.contragent} onChange={(v) => set({ contragent: v })} /></Field>
                        )}
                        {show('contact') && (
                            <Field label="Дата следующего контакта" wide>
                                <DateRange from={draft.contactFrom} to={draft.contactTo} onFrom={(v) => set({ contactFrom: v })} onTo={(v) => set({ contactTo: v })} />
                            </Field>
                        )}
                        {show('created') && (
                            <Field label="Дата оформления заказа" wide>
                                <DateRange from={draft.createdFrom} to={draft.createdTo} onFrom={(v) => set({ createdFrom: v })} onTo={(v) => set({ createdTo: v })} />
                            </Field>
                        )}
                        {show('purchase') && (
                            <Field label="В каком месяце планируете закупку?" wide>
                                <DateRange from={draft.purchaseFrom} to={draft.purchaseTo} onFrom={(v) => set({ purchaseFrom: v })} onTo={(v) => set({ purchaseTo: v })} />
                            </Field>
                        )}
                        {show('managerComment') && (
                            <Field label="Комментарий оператора"><Text value={draft.managerComment} onChange={(v) => set({ managerComment: v })} /></Field>
                        )}
                        {/* Наименование товара: ищем по составу заказа. Просьба
                            Евгении Матвеевой 06.10.2026 — иначе дубль заявки по
                            одному изделию не найти.
                            Подсказка называет оба способа: обозначение без
                            пробелов ищется целиком, слова через пробел — по
                            частям (доработка №71). */}
                        {show('itemName') && (
                            <Field label="Наименование товара"><Text value={draft.itemName} onChange={(v) => set({ itemName: v })} placeholder="«РШС-15-120-18» целиком или «стеллаж» по частям" /></Field>
                        )}
                        {/* Сколько штук этого товара в заказе (доработка №80,
                            Лена Парфёнова 05.11.2026): по одному названию
                            находятся и заказы на штуку, и на полсотни. */}
                        {show('itemQty') && (
                            <Field label="Кол-во шт"><Text value={draft.itemQty} onChange={(v) => set({ itemQty: v.replace(/[^0-9]/g, '') })} placeholder="например, 10" /></Field>
                        )}
                        {show('customerComment') && (
                            <Field label="Комментарий клиента"><Text value={draft.customerComment} onChange={(v) => set({ customerComment: v })} /></Field>
                        )}
                        {show('overdueOnly') && (
                            <Field label={'\u00A0'}>
                                {/* Подписи над галочкой нет (владелец 22.12.2026): «Только
                                    просроченные» говорит само. Пробел держит строку по высоте. */}
                                <label className="flex cursor-pointer items-center gap-1.5 py-1 text-xs text-gray-800">
                                    <input
                                        type="checkbox"
                                        checked={draft.overdueOnly}
                                        onChange={(e) => set({ overdueOnly: e.target.checked })}
                                        className="h-3.5 w-3.5 border-gray-300 text-blue-600"
                                    />
                                    Только просроченные
                                </label>
                            </Field>
                        )}
                        {show('duplicatesOnly') && (
                            <Field label="Дубли заказов">
                                <label className="flex cursor-pointer items-center gap-1.5 py-1 text-xs text-gray-800">
                                    <input
                                        type="checkbox"
                                        checked={draft.duplicatesOnly}
                                        onChange={(e) => set({ duplicatesOnly: e.target.checked })}
                                        className="h-3.5 w-3.5 border-gray-300 text-blue-600"
                                    />
                                    Только возможные дубли
                                </label>
                            </Field>
                        )}
                        {/* Поля карточки заказа: человек включает их шестерёнкой,
                            ищем по совпадению текста (решение владельца
                            05.10.2026). */}
                        {fields.filter((key) => key.startsWith('cf.')).map((key) => (
                            <Field key={key} label={registry.find((f) => f.key === key)?.label ?? key}>
                                <Text
                                    value={draft.customFields?.[key.slice(3)] ?? ''}
                                    onChange={(v) => set({
                                        customFields: { ...(draft.customFields ?? {}), [key.slice(3)]: v },
                                    })}
                                />
                            </Field>
                        ))}
                    </div>

                    <div className="mt-2 flex shrink-0 flex-wrap items-center gap-2">
                        <button
                            onClick={() => onApply(draft)}
                            className="border border-gray-400 bg-gray-50 px-4 py-1 text-xs font-semibold text-gray-800 hover:bg-gray-100"
                        >
                            Применить
                        </button>
                        {/* Снять отбор целиком одним нажатием — требование
                            золотого стандарта таблиц (§5, решение владельца
                            14.10.2026). Раньше здесь был безымянный крестик:
                            что он делает, человек узнавал, только наведя мышь. */}
                        <ClearFiltersButton
                            active={!isFilterEmpty(draft)}
                            onClear={() => { setDraft(EMPTY_FILTER); onApply(EMPTY_FILTER); }}
                        />
                        <button
                            onClick={() => setFieldsOpen(true)}
                            title="Выбрать поля фильтра"
                            className="px-1 py-1 text-base leading-none text-blue-600 hover:text-blue-700"
                        >
                            ⚙
                        </button>

                        {(presets.length > 0 || !isFilterEmpty(draft)) && (
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 border border-gray-200 bg-gray-50 px-2 py-1">
                                {presets.map((p) => (
                                    <button
                                        key={p.id}
                                        onClick={() => { const next = { ...EMPTY_FILTER, ...p.filters } as OrdersFilter; setDraft(next); onApply(next); }}
                                        title={p.owner_user_id ? 'Личный фильтр' : 'Общий фильтр отдела'}
                                        className="text-xs text-gray-700 hover:text-blue-600"
                                    >
                                        {p.name}
                                    </button>
                                ))}
                                {!isFilterEmpty(draft) && (
                                    <button onClick={savePreset} className="ml-auto text-xs text-blue-600 hover:underline">
                                        Сохранить фильтр
                                    </button>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            )}

            {fieldsOpen && (
                <ViewSettingsModal
                    title="Фильтры"
                    registry={registry}
                    selected={fields}
                    defaults={DEFAULT_FILTER_FIELDS}
                    onSave={saveFields}
                    onClose={() => setFieldsOpen(false)}
                />
            )}
        </div>
    );
}

function Field({ label, children, wide }: { label: string; children: React.ReactNode; wide?: boolean }) {
    // Диапазон дат в одну колонку не влезал: дата обрезалась до «02.1…»
    // (поймано 02.10.2026). Поэтому такие поля занимают две колонки сетки.
    return (
        <div className={wide ? 'md:col-span-2' : undefined}>
            <label className="mb-0.5 block truncate text-[12px] text-gray-600" title={label}>{label}</label>
            {children}
        </div>
    );
}

function Text({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
    return (
        <input
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            className="h-[30px] w-full border border-gray-400 px-2 text-xs text-gray-800 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none"
        />
    );
}

function DateRange({ from, to, onFrom, onTo }: { from: string; to: string; onFrom: (v: string) => void; onTo: (v: string) => void }) {
    // Даты выбираются и относительно сегодня («неделю назад», «через месяц») —
    // так же, как в RetailCRM: конкретное число менеджер обычно не помнит.
    return (
        <div className="flex items-center gap-1">
            <RelativeDateInput value={from} onChange={onFrom} title="С какой даты" />
            <span className="shrink-0 text-xs text-gray-400">—</span>
            <RelativeDateInput value={to} onChange={onTo} title="По какую дату" />
        </div>
    );
}

function Multi({ options, selected, onChange }: { options: Option[]; selected: string[]; onChange: (v: string[]) => void }) {
    const [open, setOpen] = useState(false);
    const boxRef = useRef<HTMLDivElement | null>(null);
    const label = selected.length === 0
        ? 'Выберите значения'
        : options.filter((o) => selected.includes(o.value)).map((o) => o.label).join(', ') || `Выбрано: ${selected.length}`;

    // Список закрывается кликом рядом и по Escape: после выбора значений было
    // непонятно, как его свернуть (замечание владельца 02.10.2026).
    useEffect(() => {
        if (!open) return;

        const onDocumentClick = (event: MouseEvent) => {
            if (!boxRef.current?.contains(event.target as Node)) setOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };

        document.addEventListener('mousedown', onDocumentClick);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDocumentClick);
            document.removeEventListener('keydown', onKey);
        };
    }, [open]);

    return (
        <div className="relative" ref={boxRef}>
            <button
                onClick={() => setOpen((v) => !v)}
                className="h-[30px] w-full truncate border border-gray-400 bg-white px-2 text-left text-xs hover:border-blue-500"
            >
                <span className={selected.length ? 'text-gray-900' : 'text-gray-500'}>{label}</span>
            </button>
            {open && (
                <div className="absolute z-30 mt-0.5 max-h-60 w-full min-w-[220px] overflow-y-auto border border-gray-200 bg-white shadow-lg">
                    {options.length === 0 ? (
                        <p className="px-2 py-1 text-xs text-gray-500">Значений нет</p>
                    ) : (
                        options.map((o) => (
                            <label key={o.value} className="flex cursor-pointer items-center gap-1.5 px-2 py-1 text-xs text-gray-800 hover:bg-gray-50">
                                <input
                                    type="checkbox"
                                    checked={selected.includes(o.value)}
                                    onChange={() => onChange(selected.includes(o.value) ? selected.filter((v) => v !== o.value) : [...selected, o.value])}
                                    className="h-3.5 w-3.5 border-gray-300 text-blue-600"
                                />
                                <span className="truncate">{o.label}</span>
                            </label>
                        ))
                    )}
                    {options.length > 0 && (
                        <button
                            onClick={() => setOpen(false)}
                            className="sticky bottom-0 w-full border-t border-gray-200 bg-gray-50 px-2 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-100"
                        >
                            Готово
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}
