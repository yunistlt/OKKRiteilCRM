import { redirect } from 'next/navigation';

/**
 * Настройка статусов собрана в одном окне — «Статусы и переходы».
 * Галочки ИИ-агентов, описание для ИИ и норматив теперь в карточке статуса там.
 */
export default function StatusesPage() {
    redirect('/settings/statuses/board');
}
