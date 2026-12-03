// Претензии — быстрый переход к рекламациям в веб-версии ЦехУспеха (доработка №101).
// Решение Андрея 03.12.2026: в разделе только ссылка, дела сюда не выводим —
// они живут в «Судах» (/legal/matters).
// Отдельной страницы «Рекламации» в ЦУ нет: это блок «Аналитика → Анализ NPS»,
// прямого адреса у него нет, поэтому ведём на веб-версию ЦУ и подсказываем путь.
import { TSEH_WEB_URL } from '@/lib/tseh-web';

export default function ClaimsPage() {
  return (
    <div className="min-h-screen bg-gray-50 p-4">
      <div className="mb-3 flex flex-wrap items-baseline gap-3 border-b border-gray-200 pb-2">
        <h1 className="text-xl font-bold text-gray-900">Претензии</h1>
        <a href="/legal/matters" className="text-xs font-semibold text-gray-500 hover:text-gray-900">
          Суды →
        </a>
        <a href="/legal" className="text-xs font-semibold text-gray-500 hover:text-gray-900">
          Исполнительные производства →
        </a>
      </div>

      <div className="max-w-xl bg-white p-4">
        <div className="text-sm font-semibold text-gray-900">Рекламации — в ЦехУспехе</div>
        <div className="mt-1 text-xs text-gray-600">
          Рекламации по отгруженным заказам ведутся в веб-версии ЦехУспеха. Там откройте
          «Аналитика → Анализ NPS», блок «Рекламации».
        </div>
        <div className="mt-1 text-xs text-gray-600">
          Заказ конкретного спора открывается из карточки дела в «Судах»: ссылка «Открыть в ЦехУспехе» рядом с номером заказа.
        </div>
        <a
          href={TSEH_WEB_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-3 inline-block bg-gray-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-gray-700"
        >
          Открыть ЦехУспех ↗
        </a>
      </div>
    </div>
  );
}
