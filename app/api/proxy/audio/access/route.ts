/**
 * «Можно отдать запись?» — вопрос nginx на прокси в РФ для плеера списка звонков, «Моего дня» и карточки менеджера.
 * Сам файл отсюда не идёт. Вся логика — lib/calls/recording-proxy.
 */
import { authorizeCallRecording } from '@/lib/calls/recording-proxy';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
    return authorizeCallRecording(request);
}
