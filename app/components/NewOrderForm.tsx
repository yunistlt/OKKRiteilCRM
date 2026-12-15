'use client';

// Создание заказа менеджером. Позиции подбираются прямо из каталога сайта —
// своей копии товаров у нас нет. Если каталог не отвечает, позицию можно
// вписать руками: заказ важнее подсказки.
import { createLatestRequest } from '@/lib/ui/latest-request';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { formatRub, priceSourceLabel } from '@/lib/format';
import { NumberInput } from '@/components/ui/NumberInput';
import { FormError } from '@/components/ui/FormError';

type CatalogItem = {
    id: string;
    name: string;
    price: number;
    priceLive: boolean;
    priceSource?: 'live' | 'cache' | 'none';
    category: string;
    active: boolean;
};

type Row = {
    name: string;
    quantity: number;
    price: number;
    xmlId?: string | null;
};

export default function NewOrderForm() {
    const router = useRouter();
    /**
     * Заказ из карточки клиента (`?client=`): клиент уже известен — заказ
     * привязывается к его карточке, название, ИНН, телефон и почта подставлены
     * (Андрей 11.12.2026).
     */
    const fromClient = Number(useSearchParams().get('client') ?? 0) || null;
    const [clientNote, setClientNote] = useState<string | null>(null);
    const [contactName, setContactName] = useState('');
    const [companyName, setCompanyName] = useState('');
    const [inn, setInn] = useState('');
    const [phone, setPhone] = useState('');
    const [email, setEmail] = useState('');
    const [comment, setComment] = useState('');
    /**
     * Наше юрлицо (ЗМК, ПОБТ и т. д.). Выбора не было вовсе, и заказ,
     * заведённый не на то юрлицо, приходилось переделывать — от юрлица идут
     * реквизиты, расчётный счёт и НДС (Евгения Матвеева 16.10.2026).
     * Пусто — сервер заведёт заказ на юрлицо по умолчанию.
     */
    const [site, setSite] = useState('');
    const [sellers, setSellers] = useState<Array<{ code: string; name: string }>>([]);
    const [rows, setRows] = useState<Row[]>([]);

    const [query, setQuery] = useState('');
    const [found, setFound] = useState<CatalogItem[]>([]);
    const [catalogNote, setCatalogNote] = useState<string | null>(null);
    const [searching, setSearching] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const latest = useRef(createLatestRequest());

    const search = useCallback(async (text: string) => {
        if (text.trim().length < 3) {
            latest.current.cancel();
            setSearching(false);
            setFound([]);
            setCatalogNote(null);
            return;
        }
        setSearching(true);
        try {
            const answer = await latest.current.run(async (signal) => {
                const response = await fetch(`/api/catalog/search?q=${encodeURIComponent(text.trim())}`, { signal });
                return response.json();
            });
            // Опоздавший ответ на начало ввода не затирает список.
            if (!answer) return;
            setFound(answer.value.items || []);
            setCatalogNote(answer.value.note || null);
        } catch {
            setFound([]);
            setCatalogNote('Каталог сайта не ответил — впишите позицию руками');
        }
        setSearching(false);
    }, []);

    // Юрлица — те же, что в карточке заказа: справочник витрин RetailCRM.
    // Сразу ставим то, что отмечено «по умолчанию» в настройках юрлиц
    // (доработка №95): менеджер видит, на кого заводится заказ, а не
    // безликое «по умолчанию». Уже выбранное руками не трогаем.
    useEffect(() => {
        fetch('/api/orders/sellers')
            .then((r) => r.json())
            .then((payload) => {
                setSellers(payload.sellers || []);
                if (payload.defaultSite) setSite((current) => current || payload.defaultSite);
            })
            .catch(() => setSellers([]));
    }, []);

    useEffect(() => {
        if (!fromClient) return;
        let alive = true;
        Promise.all([
            fetch(`/api/clients/${fromClient}`).then((r) => r.json()),
            fetch(`/api/clients/${fromClient}/requisites`).then((r) => r.json()).catch(() => null),
        ])
            .then(([card, req]) => {
                if (!alive) return;
                const c = card?.client;
                if (!c) { setClientNote('Карточка клиента не загрузилась — заполните данные руками'); return; }
                const name = String(c.company_name ?? '').trim();
                if (name) setCompanyName((v) => v || name);
                const innValue = String(req?.requisites?.inn ?? '').trim();
                if (innValue) setInn((v) => v || innValue);
                const firstPhone = Array.isArray(c.phones) ? c.phones.map((p: any) => (typeof p === 'string' ? p : p?.number)).find(Boolean) : null;
                if (firstPhone) setPhone((v) => v || String(firstPhone));
                if (c.email) setEmail((v) => v || String(c.email));
                setClientNote(`Заказ заводится в карточку клиента «${name || 'без названия'}»${innValue ? `, ИНН ${innValue}` : ''}`);
            })
            .catch(() => { if (alive) setClientNote('Карточка клиента не загрузилась — заполните данные руками'); });
        return () => { alive = false; };
    }, [fromClient]);

    useEffect(() => {
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => search(query), 400);
        return () => { if (timer.current) clearTimeout(timer.current); };
    }, [query, search]);

    const addRow = (item?: CatalogItem) => {
        setRows((prev) => [...prev, item
            ? { name: item.name, quantity: 1, price: item.price, xmlId: item.id }
            : { name: '', quantity: 1, price: 0 }]);
        if (item) {
            setQuery('');
            setFound([]);
        }
    };

    const total = rows.reduce((sum, row) => sum + Math.max(0, row.price * row.quantity), 0);

    const submit = async () => {
        setSaving(true);
        setError(null);
        try {
            const response = await fetch('/api/orders/create', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    customerId: fromClient,
                    contactName: contactName || null,
                    companyName: companyName || null,
                    inn: inn || null,
                    phone: phone || null,
                    email: email || null,
                    customerComment: comment || null,
                    site: site || null,
                    items: rows.map((row) => ({ name: row.name, quantity: row.quantity, price: row.price, xmlId: row.xmlId ?? null })),
                }),
            });
            const payload = await response.json();
            if (!response.ok) throw new Error(payload.error || 'Не удалось создать заказ');
            /**
             * Открываем созданный заказ, а не просто список.
             *
             * Раньше тут стоял `?number=`, а карточку список открывает по
             * `?order=` — человек оказывался на общем списке и искал свой заказ
             * руками (жалоба менеджера 08.10.2026: «завела заказ по звонку, всё
             * сохранилось, но меня выкинуло на главную страницу, не на заказ»).
             */
            router.push(`/orders?order=${encodeURIComponent(String(payload.number))}`);
        } catch (err: any) {
            setError(err.message);
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="flex h-screen flex-col bg-gray-50 p-4">
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-3 border-b border-gray-200 pb-2">
                <div className="flex items-baseline gap-3">
                    <h1 className="text-xl font-bold text-gray-900">Новый заказ</h1>
                    {!fromClient && <a href="/orders" className="text-xs font-semibold text-gray-500 hover:text-gray-900">← К заказам</a>}
                </div>
                {clientNote && <p className="w-full text-sm font-semibold text-blue-800">{clientNote}</p>}
                <div className="flex items-center gap-3 text-xs">
                    <span className="text-gray-500">Итого</span>
                    <span className="text-base font-bold text-gray-900">{formatRub(total)}</span>
                    <button
                        data-train="order-new-create"
                        onClick={submit}
                        disabled={saving}
                        className="bg-gray-900 px-4 py-2 font-semibold text-white hover:bg-gray-700 disabled:bg-gray-300"
                    >
                        {saving ? 'Создаю…' : 'Создать заказ'}
                    </button>
                </div>
            </div>

            {error && <FormError>{error}</FormError>}

            <div className="grid min-h-0 flex-1 grid-cols-1 gap-px overflow-auto bg-gray-200 lg:grid-cols-3">
                <div data-train="order-new-client" className="bg-white p-4 text-xs">
                    <div className="mb-3 font-bold uppercase tracking-wide text-gray-700">Клиент</div>
                    {[
                        ['Компания', companyName, setCompanyName, 'ООО «Ромашка»'],
                        ['ИНН', inn, setInn, '7701234567'],
                        ['Контактное лицо', contactName, setContactName, 'Иван Петров'],
                        ['Телефон', phone, setPhone, '+7 900 123-45-67'],
                        ['Почта', email, setEmail, 'client@example.ru'],
                    ].map(([label, value, setter, placeholder]: any) => (
                        <label key={label} className="mb-3 block">
                            <span className="mb-1 block text-[11px] uppercase tracking-wide text-gray-500">{label}</span>
                            <input
                                value={value}
                                onChange={(e) => setter(e.target.value)}
                                placeholder={placeholder}
                                className="w-full border border-gray-300 px-2 py-1"
                            />
                        </label>
                    ))}
                    {/* То же поле заказа, что в карточке (`orders.site`): от него
                        идут реквизиты, расчётный счёт и НДС. Имя одно на оба
                        экрана — «Наше юрлицо» (решение владельца 16.10.2026):
                        в поле лежат ЗМК, ПОБТ, ЗВТО и ИП, а не магазины сайта. */}
                    <label className="mb-3 block">
                        <span className="mb-1 block text-[11px] uppercase tracking-wide text-gray-500">Наше юрлицо</span>
                        <select
                            value={site}
                            onChange={(e) => setSite(e.target.value)}
                            className="w-full border border-gray-300 px-2 py-1"
                        >
                            <option value="">По умолчанию</option>
                            {sellers.map((seller) => (
                                <option key={seller.code} value={seller.code}>{seller.name}</option>
                            ))}
                        </select>
                    </label>
                    <label data-train="order-new-need" className="block">
                        <span className="mb-1 block text-[11px] uppercase tracking-wide text-gray-500">Что просит клиент</span>
                        <textarea
                            value={comment}
                            onChange={(e) => setComment(e.target.value)}
                            rows={4}
                            className="w-full border border-gray-300 px-2 py-1"
                        />
                    </label>
                </div>

                <div data-train="order-new-items" className="bg-white p-4 text-xs lg:col-span-2">
                    <div className="mb-3 flex items-center justify-between">
                        <span className="font-bold uppercase tracking-wide text-gray-700">Состав заказа</span>
                        <button onClick={() => addRow()} className="border border-gray-300 px-2 py-1 font-semibold text-gray-700 hover:bg-gray-100">
                            Добавить позицию руками
                        </button>
                    </div>

                    <div className="mb-3">
                        <input
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key !== 'Enter') return;
                                e.preventDefault();
                                if (timer.current) clearTimeout(timer.current);
                                search(query);
                            }}
                            placeholder="Найти товар на сайте — название или часть названия"
                            className="w-full border border-gray-300 px-2 py-1"
                        />
                        {searching && <div className="mt-1 text-gray-500">Ищу на сайте…</div>}
                        {catalogNote && <div className="mt-1 text-gray-500">{catalogNote}</div>}
                        {found.length > 0 && (
                            <div className="mt-1 max-h-48 overflow-auto border border-gray-200">
                                {found.map((item) => (
                                    <button
                                        key={item.id}
                                        onClick={() => addRow(item)}
                                        className="block w-full border-b border-gray-100 px-2 py-2 text-left hover:bg-amber-50"
                                    >
                                        <div className="text-gray-900">{item.name}</div>
                                        <div className="text-[11px] text-gray-500">
                                            {item.priceSource === 'none' ? 'Цена не указана' : formatRub(item.price)}
                                            {' · '}
                                            <span className={item.priceSource === 'none' ? 'text-amber-800' : ''}>
                                                {priceSourceLabel(item.priceSource, item.priceLive)}
                                            </span>
                                            {item.category ? ` · ${item.category}` : ''}
                                            {!item.active ? ' · снят с продажи' : ''}
                                        </div>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>

                    <table className="min-w-full text-xs">
                        <thead className="bg-gray-100 text-left text-gray-600">
                            <tr>
                                <th className="px-2 py-2">Позиция</th>
                                <th className="w-24 px-2 py-2 text-right">Кол-во</th>
                                <th className="w-32 px-2 py-2 text-right">Цена</th>
                                <th className="w-32 px-2 py-2 text-right">Сумма</th>
                                <th className="w-8 px-2 py-2"></th>
                            </tr>
                        </thead>
                        <tbody>
                            {rows.length === 0 && (
                                <tr><td colSpan={5} className="px-2 py-6 text-center text-gray-500">Позиций нет — найдите товар или добавьте руками</td></tr>
                            )}
                            {rows.map((row, index) => (
                                <tr key={index} className="border-b border-gray-100">
                                    <td className="px-2 py-2">
                                        <input
                                            value={row.name}
                                            onChange={(e) => setRows((prev) => prev.map((r, i) => i === index ? { ...r, name: e.target.value } : r))}
                                            placeholder="Название позиции"
                                            className="w-full border border-gray-300 px-2 py-1"
                                        />
                                    </td>
                                    <td className="px-2 py-2 text-right">
                                        <NumberInput
                                            value={row.quantity}
                                            onChange={(v: number | null) => setRows((prev) => prev.map((r, i) => i === index ? { ...r, quantity: Number(v) || 0 } : r))}
                                            className="w-full border border-gray-300 px-2 py-1 text-right"
                                        />
                                    </td>
                                    <td className="px-2 py-2 text-right">
                                        <NumberInput
                                            value={row.price}
                                            onChange={(v: number | null) => setRows((prev) => prev.map((r, i) => i === index ? { ...r, price: Number(v) || 0 } : r))}
                                            className="w-full border border-gray-300 px-2 py-1 text-right"
                                        />
                                    </td>
                                    <td className="px-2 py-2 text-right text-gray-900">{formatRub(Math.max(0, row.price * row.quantity))}</td>
                                    <td className="px-2 py-2 text-right">
                                        <button
                                            onClick={() => setRows((prev) => prev.filter((_, i) => i !== index))}
                                            className="text-gray-400 hover:text-red-600"
                                            title="Убрать позицию"
                                        >
                                            ×
                                        </button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
    );
}
