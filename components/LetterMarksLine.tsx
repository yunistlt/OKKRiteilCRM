/** «Открыто 16.12 в 10:40 · смотрел каталог 16.12 в 10:41» под нашим письмом. */
import type { LetterMarks } from '@/lib/email/letter-marks';

const when = (iso: string) => {
    const d = new Date(iso);
    return `${d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })} в ${d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
};

export default function LetterMarksLine({ marks }: { marks: LetterMarks }) {
    if (!marks.openedAt) {
        return (
            <span
                className="block text-[10px] text-gray-500"
                title="Почта клиента могла скрыть картинки — тогда отметка не придёт, даже если письмо прочитали."
            >
                Отметки об открытии пока нет
            </span>
        );
    }
    return (
        <span className="block text-[10px] font-semibold text-green-800">
            Открыто {when(marks.openedAt)}
            {marks.catalogAt && ` · смотрел каталог ${when(marks.catalogAt)}`}
        </span>
    );
}
