'use client';

// Юрлицо группы и комментарий юриста по делу (доработка №102).
// Юрлицо выбирается из справочника «Наши юрлица», хранится ИНН (legal_matters.our_entity_inn);
// комментарий — поле legal_matters.note.
import { useState } from 'react';
import { entityName, type LegalEntityRow, type MatterRowUi } from './matters-shared';
import { FormError } from '@/components/ui/FormError';

export default function MatterJuristBlock({
  matter,
  entities,
  onSaved,
}: {
  matter: MatterRowUi;
  entities: LegalEntityRow[];
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [entityInn, setEntityInn] = useState<string>(matter.our_entity_inn || '');
  const [note, setNote] = useState<string>(matter.note || '');

  const startEdit = () => {
    setEntityInn(matter.our_entity_inn || '');
    setNote(matter.note || '');
    setError(null);
    setEditing(true);
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(`/api/legal/matters/${matter.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ our_entity_inn: entityInn || null, note: note.trim() || null }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Не удалось сохранить');
      setEditing(false);
      onSaved();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-white p-3">
      <div className="mb-2 flex items-baseline justify-between border-b border-gray-200 pb-1">
        <span className="text-xs font-bold uppercase tracking-wide text-gray-700">Юрлицо и комментарий юриста</span>
        <button
          onClick={() => (editing ? setEditing(false) : startEdit())}
          className="text-[11px] font-semibold text-gray-500 hover:text-gray-900"
        >
          {editing ? 'Отмена' : 'Изменить'}
        </button>
      </div>

      {!editing && (
        <>
          <div className="flex gap-2 border-b border-gray-100 py-1 text-xs">
            <div className="w-40 shrink-0 text-gray-500">Юрлицо группы</div>
            <div className="text-gray-900">
              {matter.our_entity_inn ? entityName(entities, matter.our_entity_inn) : <span className="text-gray-300">—</span>}
            </div>
          </div>
          <div className="flex gap-2 py-1 text-xs">
            <div className="w-40 shrink-0 text-gray-500">Комментарий юриста</div>
            <div className="whitespace-pre-wrap text-gray-900">{matter.note || <span className="text-gray-300">—</span>}</div>
          </div>
        </>
      )}

      {editing && (
        <div className="space-y-2">
          <label className="block">
            <span className="mb-0.5 block text-[11px] uppercase tracking-wide text-gray-500">Юрлицо группы</span>
            <select
              value={entityInn}
              onChange={(event) => setEntityInn(event.target.value)}
              className="w-full border border-gray-300 px-2 py-1 text-xs"
            >
              <option value="">— не выбрано —</option>
              {entities.map((entity) => (
                <option key={entity.inn} value={entity.inn}>
                  {entity.short_name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-0.5 block text-[11px] uppercase tracking-wide text-gray-500">Комментарий юриста</span>
            <textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              rows={4}
              className="w-full border border-gray-300 px-2 py-1 text-xs"
              placeholder="Важные замечания по делу"
            />
          </label>
          {error && <FormError>{error}</FormError>}
          <button
            onClick={save}
            disabled={saving}
            className="bg-gray-900 px-3 py-1 text-xs font-semibold text-white hover:bg-gray-700 disabled:opacity-50"
          >
            {saving ? 'Сохраняем…' : 'Сохранить'}
          </button>
        </div>
      )}
    </div>
  );
}
