/**
 * Запись разговора для списка звонков. Вся логика — в lib/calls/recording-proxy.
 */
import { serveCallRecording } from '@/lib/calls/recording-proxy';

export const dynamic = 'force-dynamic';
/** До трёх попыток по 10 с, если хранилище Телфина рвёт отдачу. */
export const maxDuration = 60;

export async function GET(request: Request) {
    return serveCallRecording(request);
}
