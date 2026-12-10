'use client';

import React, { useEffect, useState, useMemo } from 'react';
import { saveManagerSettings, getSalaryRoster, saveSalaryRoster, saveManagerExtensions, saveCallTransferTargets, saveWorkModes, saveOwnCrmManagers, previewOwnCrmTakeover, previewStaffTakeover, runStaffTakeover } from './actions';
import Link from 'next/link';
import { WORK_MODES } from '@/lib/sales-rop/work-mode';

type RosterInfo = { inSalary: boolean; candidates: { code: string; name: string }[]; resolvedName: string | null; needsChoice: boolean };

export default function ManagerSettingsPage() {
    const [managers, setManagers] = useState<any[]>([]);
    const [controlledIds, setControlledIds] = useState<Set<number>>(new Set());
    const [salaryIds, setSalaryIds] = useState<Set<number>>(new Set());
    const [roster, setRoster] = useState<Record<number, RosterInfo>>({});
    const [roleChoice, setRoleChoice] = useState<Record<number, string>>({}); // managerId → выбранная схема (для 2+ ролей)
    const [extensions, setExtensions] = useState<Record<number, string>>({}); // managerId → добавочный Телфина
    const [origExtensions, setOrigExtensions] = useState<Record<number, string>>({}); // исходные значения для диффа
    const [transferIds, setTransferIds] = useState<Set<number>>(new Set()); // на кого можно переводить входящий звонок
    const [origTransferIds, setOrigTransferIds] = useState<Set<number>>(new Set());
    const [workModes, setWorkModes] = useState<Record<number, string>>({}); // формат работы менеджера
    const [origWorkModes, setOrigWorkModes] = useState<Record<number, string>>({});
    const [ownCrmIds, setOwnCrmIds] = useState<Set<number>>(new Set()); // кто работает в нашей CRM
    const [origOwnCrmIds, setOrigOwnCrmIds] = useState<Set<number>>(new Set());
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [search, setSearch] = useState('');
    const [showSqlGuide, setShowSqlGuide] = useState(false);
    const [saveMessage, setSaveMessage] = useState('');
    // Переезд всего отдела одним действием (решение владельца 02.10.2026:
    // 04.10.2026 включаем свою CRM всем сотрудникам).
    const [staffPlan, setStaffPlan] = useState<any[] | null>(null);
    const [staffBusy, setStaffBusy] = useState(false);
    const [staffDone, setStaffDone] = useState<string | null>(null);

    useEffect(() => {
        async function load() {
            try {
                // 1. Fetch all managers
                const mRes = await fetch('/api/managers');
                const mData = await mRes.json();

                // 2. Fetch controlled settings
                const sRes = await fetch('/api/managers/controlled');
                const sData = await sRes.json();

                setManagers(mData || []);
                setControlledIds(new Set((sData || []).map((s: any) => s.id)));

                // Добавочные Телфина (для AI-секретаря)
                const extMap: Record<number, string> = {};
                for (const m of (mData || [])) extMap[m.id] = m.telphin_extension || '';
                setExtensions(extMap);
                setOrigExtensions(extMap);

                // На кого разрешён перевод входящего звонка
                const transfer = new Set<number>((mData || []).filter((m: any) => m.accepts_call_transfer).map((m: any) => Number(m.id)));
                setTransferIds(transfer);
                setOrigTransferIds(new Set(transfer));

                // Формат работы: «по Моему дню» или «по Списку заказов»
                const modes: Record<number, string> = {};
                for (const m of (mData || [])) modes[m.id] = m.work_mode === 'my_day' ? 'my_day' : 'orders_list';
                setWorkModes(modes);
                setOrigWorkModes(modes);

                // Кто переведён на нашу базу
                const own = new Set<number>((mData || []).filter((m: any) => m.own_crm).map((m: any) => Number(m.id)));
                setOwnCrmIds(own);
                setOrigOwnCrmIds(new Set(own));

                // 3. Реестр ЗП (участие + роль из групп RetailCRM)
                const rosterRows = await getSalaryRoster();
                const rMap: Record<number, RosterInfo> = {};
                const sIds = new Set<number>();
                const choices: Record<number, string> = {};
                for (const r of rosterRows) {
                    rMap[r.managerId] = { inSalary: r.inSalary, candidates: r.candidates, resolvedName: r.resolvedName, needsChoice: r.needsChoice };
                    if (r.inSalary) sIds.add(r.managerId);
                    if (r.resolved) choices[r.managerId] = r.resolved;
                }
                setRoster(rMap);
                setSalaryIds(sIds);
                setRoleChoice(choices);
            } catch (e) {
                console.error(e);
            } finally {
                setLoading(false);
            }
        }
        load();
    }, []);

    const filteredManagers = useMemo(() => {
        return managers.filter(m =>
            `${m.first_name || ''} ${m.last_name || ''}`.toLowerCase().includes(search.toLowerCase()) ||
            m.id.toString().includes(search)
        );
    }, [managers, search]);

    const handleToggle = (id: number) => {
        const next = new Set(controlledIds);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        setControlledIds(next);
    };

    const toggleSalary = (id: number) => {
        setSalaryIds((prev) => {
            const n = new Set(prev);
            n.has(id) ? n.delete(id) : n.add(id);
            return n;
        });
    };

    /**
     * Переезд менеджера — решение с последствиями: его заказы RetailCRM
     * становятся нашими, обратно автоматически не возвращаются. Поэтому
     * показываем, сколько заказов заберём, и спрашиваем до включения.
     */
    const toggleTransfer = (id: number) => {
        setTransferIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
        });
    };

    const toggleOwnCrm = async (id: number) => {
        const turningOn = !ownCrmIds.has(id);

        if (!turningOn) {
            const confirmed = window.confirm(
                'Вернуть заказы менеджера под RetailCRM?\n\n'
                + 'Синхронизация снова начнёт их обновлять, и всё, что наработали у нас за это время '
                + '(правки состава, комментарии, статусы), затрётся версией из RetailCRM.\n'
                + 'Заказы, заведённые у нас (номер с буквой «А»), останутся нашими — в RetailCRM их нет.\n\n'
                + 'Возвращаем?',
            );
            if (!confirmed) return;
        }

        if (turningOn) {
            const preview = await previewOwnCrmTakeover(id);
            const confirmed = window.confirm(
                `Переезд менеджера в нашу CRM.\n\n`
                + `Его заказов: ${preview.total.toLocaleString('ru-RU')} — все они станут нашими.\n`
                + `По ним: правки идут только в нашу базу, данные из RetailCRM больше не принимаются, наружу ничего не уходит.\n`
                + `В RetailCRM эти заказы застынут на сегодняшнем дне — в цех передавать руками.\n\n`
                + `Вернуть назад можно: снять переключатель, и синхронизация снова начнёт их обновлять. `
                + `Но наработанное у нас за это время затрётся версией из RetailCRM.\n\n`
                + `Переводим?`,
            );
            if (!confirmed) return;
        }

        setOwnCrmIds((prev) => {
            const n = new Set(prev);
            n.has(id) ? n.delete(id) : n.add(id);
            return n;
        });
    };

    const handleExtensionChange = (id: number, value: string) => {
        setExtensions((prev) => ({ ...prev, [id]: value.replace(/[^0-9]/g, '') }));
    };

    const handleSave = async () => {
        setSaving(true);
        setSaveMessage('');
        try {
            // Реестр ЗП: участники + выбор роли для конфликтных (2+ кандидата)
            const choices = Array.from(salaryIds)
                .filter((id) => (roster[id]?.candidates.length ?? 0) > 1 && roleChoice[id])
                .map((id) => ({ managerId: id, schemeCode: roleChoice[id] }));
            const salaryRes = await saveSalaryRoster(Array.from(salaryIds), choices);
            if (!salaryRes.success && salaryRes.errorType !== 'TABLE_MISSING') {
                alert('Ошибка сохранения реестра ЗП: ' + (salaryRes.error || 'неизвестная'));
            }

            // Добавочные Телфина — сохраняем только изменённые
            const changedExt = Object.keys(extensions)
                .map(Number)
                .filter((id) => (extensions[id] || '') !== (origExtensions[id] || ''))
                .map((id) => ({ managerId: id, extension: extensions[id] || '' }));
            if (changedExt.length > 0) {
                const extRes = await saveManagerExtensions(changedExt);
                if (extRes.success) {
                    setOrigExtensions((prev) => ({ ...prev, ...Object.fromEntries(changedExt.map((c) => [c.managerId, c.extension])) }));
                } else if (extRes.errorType === 'COLUMN_MISSING') {
                    alert('Поле «Доб. Телфин» не создано в БД. Примените миграцию 20260628_telphin_secretary.sql');
                } else {
                    alert('Ошибка сохранения добавочных: ' + (extRes.error || 'неизвестная'));
                }
            }

            // Перевод звонка — сохраняем только изменившихся
            const transferChanged = managers
                .map((m: any) => Number(m.id))
                .filter((id) => transferIds.has(id) !== origTransferIds.has(id))
                .map((id) => ({ managerId: id, accepts: transferIds.has(id) }));
            if (transferChanged.length > 0) {
                const tRes = await saveCallTransferTargets(transferChanged);
                if (tRes.success) {
                    setOrigTransferIds(new Set(transferIds));
                } else if (tRes.errorType === 'COLUMN_MISSING') {
                    alert('Поле «Перевод звонка» не создано в БД. Примените миграцию 20261013_call_transfer_targets.sql');
                } else {
                    alert('Ошибка сохранения перевода звонка: ' + (tRes.error || 'неизвестная'));
                }
            }

            // Формат работы — сохраняем только изменившихся
            const modeChanged = managers
                .map((m: any) => Number(m.id))
                .filter((id) => (workModes[id] ?? 'orders_list') !== (origWorkModes[id] ?? 'orders_list'))
                .map((id) => ({ managerId: id, mode: workModes[id] }));
            if (modeChanged.length > 0) {
                const wRes = await saveWorkModes(modeChanged);
                if (wRes.success) {
                    setOrigWorkModes({ ...workModes });
                } else if (wRes.errorType === 'COLUMN_MISSING') {
                    alert('Поле «Формат работы» не создано в БД. Примените миграцию 20261210_managers_work_mode.sql');
                } else {
                    alert('Ошибка сохранения формата работы: ' + (wRes.error || 'неизвестная'));
                }
            }

            // Наша CRM — сохраняем только изменившихся
            const ownChanged = managers
                .map((m: any) => Number(m.id))
                .filter((id) => ownCrmIds.has(id) !== origOwnCrmIds.has(id))
                .map((id) => ({ managerId: id, ownCrm: ownCrmIds.has(id) }));
            if (ownChanged.length > 0) {
                const ownRes = await saveOwnCrmManagers(ownChanged);
                if (ownRes.success) {
                    setOrigOwnCrmIds(new Set(ownCrmIds));
                    const movedOrders = (ownRes.taken || []).reduce((sum: number, t: any) => sum + t.orders, 0);
                    if (movedOrders > 0) {
                        setSaveMessage(`Переезд выполнен: ${movedOrders.toLocaleString('ru-RU')} заказов теперь ведутся в нашей CRM.`);
                    } else if (movedOrders < 0) {
                        setSaveMessage(`Возврат выполнен: ${Math.abs(movedOrders).toLocaleString('ru-RU')} заказов снова обновляются из RetailCRM.`);
                    }
                } else if (ownRes.errorType === 'COLUMN_MISSING') {
                    alert('Поле «Наша CRM» не создано в БД. Примените миграцию 20261001_own_orders.sql');
                } else {
                    alert('Ошибка сохранения признака «Наша CRM»: ' + (ownRes.error || 'неизвестная'));
                }
            }

            const result = await saveManagerSettings(Array.from(controlledIds));
            if (result.success) {
                const created = Array.isArray(result.createdAccounts) ? result.createdAccounts : [];
                const skipped = Array.isArray(result.skippedAccounts) ? result.skippedAccounts : [];
                if (created.length > 0) {
                    setSaveMessage(`Настройки сохранены. Созданы учётки ОКК: ${created.join(', ')}.`);
                } else {
                    setSaveMessage(`Настройки сохранены. Новые учётки не требовались${skipped.length > 0 ? '.' : '.'}`);
                }
                setShowSqlGuide(false);
            } else if (result.errorType === 'TABLE_MISSING') {
                setShowSqlGuide(true);
            } else {
                alert('Ошибка при сохранении: ' + (result.error || 'Неизвестная ошибка'));
            }
        } catch (e) {
            alert('Критическая ошибка при сохранении');
        } finally {
            setSaving(false);
        }
    };

    const openStaffTakeover = async () => {
        setStaffBusy(true);
        setStaffDone(null);
        try {
            const result = await previewStaffTakeover();
            if (!result.success) throw new Error(result.error);
            setStaffPlan(result.rows);
        } catch (e: any) {
            alert('Не удалось посчитать переезд: ' + e.message);
        } finally {
            setStaffBusy(false);
        }
    };

    const confirmStaffTakeover = async () => {
        setStaffBusy(true);
        try {
            const result = await runStaffTakeover();
            if (!result.success) throw new Error(result.error);

            const moved = (result.moved || []).map((row: any) => `${row.name} — ${row.orders.toLocaleString('ru-RU')} заказов`);
            setStaffDone(moved.length
                ? `Переведены: ${moved.join('; ')}.`
                : 'Переводить было некого — все уже работают в нашей CRM.');
            setStaffPlan(null);

            const refreshed = await fetch('/api/managers').then((r) => r.json());
            setManagers(refreshed || []);
            const own = new Set<number>((refreshed || []).filter((m: any) => m.own_crm).map((m: any) => Number(m.id)));
            setOwnCrmIds(own);
            setOrigOwnCrmIds(new Set(own));
        } catch (e: any) {
            alert('Переезд не прошёл: ' + e.message);
        } finally {
            setStaffBusy(false);
        }
    };

    if (loading) return (
        <div className="flex flex-col items-center justify-center min-h-[400px]">
            <div className="animate-spin rounded-[50%] h-12 w-12 border-b-2 border-blue-600 mb-4"></div>
            <div className="text-gray-500 font-bold">Загружаем список менеджеров...</div>
        </div>
    );

    return (
        <div className="w-full px-4 py-6 md:px-6 md:py-8">
            {/* Compact Header */}
            <div className="flex flex-col gap-4 mb-6">
                {/* Mobile-first text */}
                <p className="text-sm text-gray-500 font-medium">
                    «Контроль» — анализ нарушений. «В ЗП» — участие в расчёте зарплаты (роль приходит из групп RetailCRM; при нескольких ролях выберите нужную). «Доб. Телфин» — внутренний номер для перевода звонка AI-секретарём (пусто = не настроено, перевод на оператора). «Перевод звонка» — входящий звонок от клиента этого человека переводится сразу на его добавочный; выключено — звонок идёт в общую очередь отдела. «Формат работы» — «Работа по Списку заказов»: менеджер сам выбирает заказ, как было; «Работа по Моему дню»: «Мой день» показывает план дня, затем по одному заказу, следующий — кнопкой «Дальше» после действий. «Наша CRM» — переезд менеджера: он работает только у нас, и его заказы RetailCRM тоже становятся нашими. По таким заказам данные из RetailCRM не принимаются и наружу не отправляются; новые заявки получают номер с буквой «А».
                </p>
                <div className="flex flex-col gap-2 md:flex-row md:items-center">
                    <button
                        onClick={handleSave}
                        disabled={saving}
                        className="w-full bg-blue-600 text-white py-3 rounded-xl font-bold uppercase tracking-wider text-xs hover:bg-blue-700 disabled:opacity-50 transition-all shadow-sm md:w-auto md:px-8"
                    >
                        {saving ? 'Сохранение...' : 'Сохранить изменения'}
                    </button>
                    {/* Одно действие на весь отдел: 04.10.2026 своя CRM включается всем. */}
                    <button
                        onClick={openStaffTakeover}
                        disabled={staffBusy}
                        className="w-full border border-gray-300 py-3 px-4 text-xs font-bold uppercase tracking-wider text-gray-700 hover:bg-gray-100 disabled:text-gray-400 md:w-auto"
                    >
                        {staffBusy && !staffPlan ? 'Считаем…' : 'Перевести весь отдел в нашу CRM'}
                    </button>
                </div>
            </div>

            {staffDone && (
                <div className="mb-4 border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">{staffDone}</div>
            )}

            {staffPlan && (
                <div className="mb-6 border border-gray-300 bg-white">
                    <div className="border-b border-gray-200 bg-gray-100 px-4 py-2 text-xs font-bold uppercase tracking-wide text-gray-700">
                        Переезд всего отдела — что произойдёт
                    </div>
                    <table className="w-full text-xs">
                        <thead>
                            <tr className="border-b border-gray-200 text-left text-[11px] uppercase tracking-wide text-gray-500">
                                <th className="px-4 py-2">Сотрудник</th>
                                <th className="px-4 py-2">Заказов</th>
                                <th className="px-4 py-2">Уже наши</th>
                                <th className="px-4 py-2">Что будет</th>
                            </tr>
                        </thead>
                        <tbody>
                            {staffPlan.map((row: any) => (
                                <tr key={row.managerId} className="border-b border-gray-100">
                                    <td className="px-4 py-2 font-semibold text-gray-900">{row.name}</td>
                                    <td className="px-4 py-2">{Number(row.orders).toLocaleString('ru-RU')}</td>
                                    <td className="px-4 py-2">{Number(row.own).toLocaleString('ru-RU')}</td>
                                    <td className={`px-4 py-2 ${row.willTake ? 'text-gray-900' : 'text-gray-500'}`}>
                                        {row.willTake
                                            ? `переведём, заберём ${(Number(row.orders) - Number(row.own)).toLocaleString('ru-RU')} заказов`
                                            : `пропустим: ${row.skip}`}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    <div className="border-t border-gray-200 px-4 py-3 text-xs text-gray-600">
                        После перевода эти заказы живут только у нас: данные из RetailCRM по ним не
                        принимаются и наружу не отправляются, в RetailCRM они застынут на сегодняшнем
                        виде. Обратно вернуть можно, но наработанное у нас затрётся снимком из RetailCRM.
                    </div>
                    <div className="flex items-center gap-3 border-t border-gray-200 px-4 py-3">
                        <button
                            onClick={confirmStaffTakeover}
                            disabled={staffBusy || !staffPlan.some((row: any) => row.willTake)}
                            className="border border-gray-900 bg-gray-900 px-4 py-2 text-xs font-bold uppercase tracking-wider text-white hover:bg-black disabled:border-gray-300 disabled:bg-gray-300"
                        >
                            {staffBusy ? 'Переводим…' : `Перевести ${staffPlan.filter((row: any) => row.willTake).length} сотрудников`}
                        </button>
                        <button
                            onClick={() => setStaffPlan(null)}
                            className="text-xs font-bold text-gray-500 hover:underline"
                        >
                            Отменить
                        </button>
                    </div>
                </div>
            )}

            {saveMessage && (
                <div className="mb-4 rounded-2xl border border-green-100 bg-green-50 px-4 py-3 text-sm text-green-700">
                    {saveMessage}
                </div>
            )}

            {showSqlGuide && (
                <div className="mb-8 p-4 md:p-8 bg-amber-50 border-2 border-amber-200 rounded-3xl animate-in fade-in slide-in-from-top-4 duration-500">
                    <div className="flex flex-col md:flex-row items-start gap-4">
                        <div className="text-3xl">⚠️</div>
                        <div>
                            <h3 className="text-lg md:text-xl font-bold text-amber-900 mb-2">Таблица не создана в базе данных</h3>
                            <p className="text-amber-800 text-xs md:text-sm mb-6 leading-relaxed">
                                Для сохранения настроек контроля необходимо создать таблицу `manager_settings` в вашем Supabase.
                                Пожалуйста, скопируйте этот SQL-запрос и выполните его в **SQL Editor** панели Supabase:
                            </p>
                            <div className="relative group">
                                <pre className="bg-white p-4 md:p-6 rounded-2xl text-[10px] md:text-[11px] font-mono text-gray-800 border border-amber-200 overflow-x-auto select-all">
                                    {`CREATE TABLE IF NOT EXISTS manager_settings (
    id int8 PRIMARY KEY REFERENCES managers(id) ON DELETE CASCADE,
    is_controlled boolean DEFAULT false,
    updated_at timestamptz DEFAULT now()
);
ALTER TABLE manager_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Allow public full access" ON manager_settings USING (true) WITH CHECK (true);
GRANT ALL ON manager_settings TO anon, authenticated, service_role;
NOTIFY pgrst, 'reload config';`}
                                </pre>
                            </div>
                            <p className="mt-4 text-[10px] md:text-xs font-bold text-amber-900 italic">
                                После выполнения запроса попробуйте нажать кнопку «Сохранить» еще раз.
                            </p>
                        </div>
                    </div>
                </div>
            )}

            <div className="bg-white rounded-xl md:rounded-3xl shadow-sm border border-gray-200 overflow-hidden">
                <div className="p-3 border-b border-gray-100 bg-gray-50/50">
                    <input
                        type="text"
                        placeholder="Поиск..."
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        className="w-full bg-white border border-gray-200 rounded-lg p-2 text-sm text-gray-900 focus:border-blue-500 transition-all outline-none"
                    />
                </div>
                <div className="max-h-[600px] overflow-y-auto">
                    {/* Mobile List View */}
                    <div className="md:hidden divide-y divide-gray-100">
                        {filteredManagers.map((m) => (
                            <div key={m.id} className="p-3 flex items-center justify-between active:bg-gray-50" onClick={() => handleToggle(m.id)}>
                                <div className="flex items-center gap-3 overflow-hidden">
                                    {/* Toggle */}
                                    <div className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${controlledIds.has(m.id) ? 'bg-blue-600' : 'bg-gray-200'}`}>
                                        <span className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${controlledIds.has(m.id) ? 'translate-x-4' : 'translate-x-0'}`} />
                                    </div>

                                    <div className="flex flex-col min-w-0">
                                        <span className="text-sm font-bold text-gray-900 truncate">
                                            {m.first_name} {m.last_name}
                                        </span>
                                        <div className="flex items-center gap-2">
                                            <span className="text-[10px] text-gray-400">ID: {m.id}</span>
                                            {m.active ? (
                                                <span className="text-[10px] text-green-600 font-medium">Активен</span>
                                            ) : (
                                                <span className="text-[10px] text-gray-400">He активен</span>
                                            )}
                                            {m.has_okk_access ? (
                                                <span className="text-[10px] text-blue-600 font-medium" data-ui-audit-code="ok">Доступ: {m.okk_username || 'есть'}</span>
                                            ) : (
                                                <span className="text-[10px] text-amber-600 font-medium">Нет доступа</span>
                                            )}
                                        </div>
                                    </div>
                                </div>
                                <div className="flex flex-col items-end gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                                    <button type="button" onClick={() => toggleSalary(m.id)} title="Участвует в ЗП" className="flex items-center gap-1">
                                        <span className="text-[9px] uppercase tracking-wider text-gray-400 font-bold">ЗП</span>
                                        <div className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors ${salaryIds.has(m.id) ? 'bg-emerald-600' : 'bg-gray-200'}`}>
                                            <span className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${salaryIds.has(m.id) ? 'translate-x-4' : 'translate-x-0'}`} />
                                        </div>
                                    </button>
                                    {salaryIds.has(m.id) && (roster[m.id]?.candidates.length ?? 0) > 1 ? (
                                        <select value={roleChoice[m.id] ?? ''} onChange={(e) => setRoleChoice((prev) => ({ ...prev, [m.id]: e.target.value }))} className="border border-gray-300 rounded px-1 py-0.5 text-[10px]">
                                            <option value="">— роль —</option>
                                            {(roster[m.id]?.candidates ?? []).map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
                                        </select>
                                    ) : salaryIds.has(m.id) && roster[m.id]?.resolvedName ? (
                                        <span className="text-[9px] text-gray-500">{roster[m.id]?.resolvedName}</span>
                                    ) : null}
                                    <div className="flex items-center gap-1">
                                        <span className="text-[9px] uppercase tracking-wider text-gray-400 font-bold">Доб.</span>
                                        <input
                                            type="text"
                                            inputMode="numeric"
                                            value={extensions[m.id] ?? ''}
                                            onChange={(e) => handleExtensionChange(m.id, e.target.value)}
                                            placeholder="—"
                                            className="w-16 border border-gray-300 rounded px-1 py-0.5 text-[10px] tabular-nums outline-none"
                                        />
                                    </div>
                                    <button type="button" onClick={() => toggleTransfer(m.id)} title="Можно переводить входящий звонок на этого человека" className="flex items-center gap-1">
                                        <span className="text-[9px] uppercase tracking-wider text-gray-400 font-bold">Перевод</span>
                                        <div className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors ${transferIds.has(m.id) ? 'bg-blue-600' : 'bg-gray-200'}`}>
                                            <span className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${transferIds.has(m.id) ? 'translate-x-4' : 'translate-x-0'}`} />
                                        </div>
                                    </button>
                                    <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                                        <span className="text-[9px] uppercase tracking-wider text-gray-400 font-bold">Формат</span>
                                        <select
                                            value={workModes[m.id] ?? 'orders_list'}
                                            onChange={(e) => setWorkModes((prev) => ({ ...prev, [m.id]: e.target.value }))}
                                            className="border border-gray-300 rounded px-1 py-0.5 text-[10px]"
                                        >
                                            {WORK_MODES.map((w) => <option key={w.code} value={w.code}>{w.name}</option>)}
                                        </select>
                                    </div>
                                    <button type="button" onClick={() => toggleOwnCrm(m.id)} title="Заказы ведутся в нашей базе" className="flex items-center gap-1">
                                        <span className="text-[9px] uppercase tracking-wider text-gray-400 font-bold">Наша CRM</span>
                                        <div className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors ${ownCrmIds.has(m.id) ? 'bg-gray-900' : 'bg-gray-200'}`}>
                                            <span className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${ownCrmIds.has(m.id) ? 'translate-x-4' : 'translate-x-0'}`} />
                                        </div>
                                    </button>
                                </div>
                            </div>
                        ))}
                    </div>

                    {/* Desktop Table View */}
                    <div className="hidden md:block overflow-x-auto">
                        <table className="w-full text-left border-collapse min-w-[500px]">
                            <thead>
                                <tr className="bg-gray-50/50 text-gray-400 text-[10px] uppercase tracking-[0.2em] font-black border-b border-gray-100 sticky top-0 bg-white">
                                    <th className="p-4 md:p-6">Контроль</th>
                                    <th className="p-4 md:p-6 text-center w-16">ID</th>
                                    <th className="p-4 md:p-6">ФИО Менеджера</th>
                                    <th className="p-4 md:p-6">RetailCRM</th>
                                    <th className="p-4 md:p-6">Доступ в ОКК</th>
                                    <th className="p-4 md:p-6">В ЗП / Роль</th>
                                    <th className="p-4 md:p-6">Доб. Телфин</th>
                                    <th className="p-4 md:p-6">Перевод звонка</th>
                                    <th className="p-4 md:p-6">Формат работы</th>
                                    <th className="p-4 md:p-6">Наша CRM</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-100">
                                {filteredManagers.map((m) => (
                                    <tr key={m.id} className="hover:bg-blue-50/20 transition-all duration-200 cursor-pointer" onClick={() => handleToggle(m.id)}>
                                        <td className="p-4 md:p-6 w-32">
                                            <div className="flex items-center justify-center">
                                                <div className={`w-10 h-5 md:w-12 md:h-6 rounded-full p-1 transition-all duration-300 ${controlledIds.has(m.id) ? 'bg-blue-600' : 'bg-gray-200'}`}>
                                                    <div className={`w-3 h-3 md:w-4 md:h-4 bg-white rounded-full transition-all duration-300 ${controlledIds.has(m.id) ? 'translate-x-5 md:translate-x-6' : 'translate-x-0'}`}></div>
                                                </div>
                                            </div>
                                        </td>
                                        <td className="p-4 md:p-6 font-bold text-gray-400 tabular-nums text-center text-xs md:text-sm">
                                            {m.id}
                                        </td>
                                        <td className="p-4 md:p-6 font-black text-gray-900 uppercase tracking-tight text-xs md:text-sm">
                                            {m.first_name} {m.last_name}
                                        </td>
                                        <td className="p-4 md:p-6 text-center sm:text-left">
                                            {m.active ? (
                                                <span className="bg-green-50 text-green-700 px-2 py-1 md:px-3 rounded-full text-[8px] md:text-[10px] font-black uppercase tracking-widest ring-1 ring-green-600/20">Активен</span>
                                            ) : (
                                                <span className="bg-gray-50 text-gray-400 px-2 py-1 md:px-3 rounded-full text-[8px] md:text-[10px] font-black uppercase tracking-widest ring-1 ring-gray-600/10">Не активен</span>
                                            )}
                                        </td>
                                        <td className="p-4 md:p-6 text-xs md:text-sm">
                                            {m.has_okk_access ? (
                                                <span className="bg-blue-50 text-blue-700 px-2 py-1 md:px-3 rounded-full text-[8px] md:text-[10px] font-black uppercase tracking-widest ring-1 ring-blue-600/20">
                                                    <span data-ui-audit-code="ok">{m.okk_username || 'Доступ создан'}</span>
                                                </span>
                                            ) : (
                                                <span className="bg-amber-50 text-amber-700 px-2 py-1 md:px-3 rounded-full text-[8px] md:text-[10px] font-black uppercase tracking-widest ring-1 ring-amber-600/20">
                                                    Нет доступа
                                                </span>
                                            )}
                                        </td>
                                        <td className="p-4 md:p-6" onClick={(e) => e.stopPropagation()}>
                                            {(() => {
                                                const info = roster[m.id];
                                                const cands = info?.candidates ?? [];
                                                const inSal = salaryIds.has(m.id);
                                                return (
                                                    <div className="flex items-center gap-3">
                                                        <button type="button" onClick={() => toggleSalary(m.id)} title="Участвует в расчёте ЗП">
                                                            <div className={`w-10 h-5 md:w-12 md:h-6 rounded-full p-1 transition-all duration-300 ${inSal ? 'bg-emerald-600' : 'bg-gray-200'}`}>
                                                                <div className={`w-3 h-3 md:w-4 md:h-4 bg-white rounded-full transition-all duration-300 ${inSal ? 'translate-x-5 md:translate-x-6' : 'translate-x-0'}`}></div>
                                                            </div>
                                                        </button>
                                                        {!inSal ? null : cands.length === 0 ? (
                                                            <span className="text-[10px] text-amber-600 font-medium">нет роли из групп RetailCRM</span>
                                                        ) : cands.length === 1 ? (
                                                            <span className="bg-gray-100 text-gray-700 px-2 py-1 rounded-full text-[10px] font-bold">{info?.resolvedName || cands[0].name}</span>
                                                        ) : (
                                                            <select
                                                                value={roleChoice[m.id] ?? ''}
                                                                onChange={(e) => setRoleChoice((prev) => ({ ...prev, [m.id]: e.target.value }))}
                                                                className="border border-gray-300 rounded-lg px-2 py-1 text-xs"
                                                            >
                                                                <option value="">— выберите роль —</option>
                                                                {cands.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
                                                            </select>
                                                        )}
                                                    </div>
                                                );
                                            })()}
                                        </td>
                                        <td className="p-4 md:p-6" onClick={(e) => e.stopPropagation()}>
                                            <input
                                                type="text"
                                                inputMode="numeric"
                                                value={extensions[m.id] ?? ''}
                                                onChange={(e) => handleExtensionChange(m.id, e.target.value)}
                                                placeholder="не настроено"
                                                className="w-24 border border-gray-300 rounded-lg px-2 py-1 text-xs tabular-nums focus:border-blue-500 outline-none"
                                            />
                                        </td>
                                        <td className="p-4 md:p-6" onClick={(e) => e.stopPropagation()}>
                                            <button type="button" onClick={() => toggleTransfer(m.id)} title="Можно переводить входящий звонок на этого человека">
                                                <div className={`w-10 h-5 md:w-12 md:h-6 rounded-full p-1 transition-all duration-300 ${transferIds.has(m.id) ? 'bg-blue-600' : 'bg-gray-200'}`}>
                                                    <div className={`w-3 h-3 md:w-4 md:h-4 bg-white rounded-full transition-all duration-300 ${transferIds.has(m.id) ? 'translate-x-5 md:translate-x-6' : 'translate-x-0'}`}></div>
                                                </div>
                                            </button>
                                        </td>
                                        <td className="p-4 md:p-6" onClick={(e) => e.stopPropagation()}>
                                            <select
                                            value={workModes[m.id] ?? 'orders_list'}
                                            onChange={(e) => setWorkModes((prev) => ({ ...prev, [m.id]: e.target.value }))}
                                            className="border border-gray-300 rounded-lg px-2 py-1 text-xs"
                                        >
                                            {WORK_MODES.map((w) => <option key={w.code} value={w.code}>{w.name}</option>)}
                                        </select>
                                        </td>
                                        <td className="p-4 md:p-6" onClick={(e) => e.stopPropagation()}>
                                            <button type="button" onClick={() => toggleOwnCrm(m.id)} title="Заказы этого менеджера ведутся в нашей базе">
                                                <div className={`w-10 h-5 md:w-12 md:h-6 rounded-full p-1 transition-all duration-300 ${ownCrmIds.has(m.id) ? 'bg-gray-900' : 'bg-gray-200'}`}>
                                                    <div className={`w-3 h-3 md:w-4 md:h-4 bg-white rounded-full transition-all duration-300 ${ownCrmIds.has(m.id) ? 'translate-x-5 md:translate-x-6' : 'translate-x-0'}`}></div>
                                                </div>
                                            </button>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>
    );
}
