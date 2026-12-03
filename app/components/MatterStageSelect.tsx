'use client';

// Смена стадии дела одним выбором — прямо в реестре и в шапке карточки.
//
// Андрей 03.12.2026: «слишком много кликов, чтобы просто перекинуть дело в
// другой раздел». Раньше стадия менялась только через «Записать действие» с
// заполнением формы. Запись в журнал при этом остаётся: смена стадии уходит
// событием «Стадия: было → стало», и история дела не расходится с реестром.
import { useState } from 'react';
import { dictName, type Dictionaries } from './matters-shared';

export default function MatterStageSelect({
  matterId,
  stage,
  dictionaries,
  onChanged,
}: {
  matterId: number;
  stage: string;
  dictionaries: Dictionaries;
  onChanged: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const stages = dictionaries.stage || [];

  const change = async (next: string) => {
    if (!next || next === stage) return;
    setSaving(true);
    try {
      const response = await fetch('/api/legal/matters/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          matter_id: matterId,
          kind: 'stage_change',
          title: `Стадия: ${dictName(dictionaries, 'stage', stage)} → ${dictName(dictionaries, 'stage', next)}`,
          stage_after: next,
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Не удалось сменить стадию');
      onChanged();
    } catch (err: any) {
      window.alert(err.message);
    } finally {
      setSaving(false);
    }
  };

  // Справочник ещё не пришёл — показываем название как текст, без выбора.
  if (!stages.length) {
    return <span className="bg-gray-100 px-1 py-0.5 font-semibold text-gray-800">{dictName(dictionaries, 'stage', stage)}</span>;
  }

  return (
    <select
      value={stage}
      disabled={saving}
      title="Сменить стадию"
      onClick={(event) => event.stopPropagation()}
      onChange={(event) => void change(event.target.value)}
      className="cursor-pointer border border-gray-200 bg-gray-100 px-1 py-0.5 text-xs font-semibold text-gray-800 hover:border-gray-400 disabled:opacity-50"
    >
      {stages.map((item) => (
        <option key={item.code} value={item.code}>
          {item.name}
        </option>
      ))}
    </select>
  );
}
