'use client';

import CallRecordingButton from '@/components/calls/CallRecordingButton';
import OrderNumberLink from '@/components/ui/OrderNumberLink';

export type DayCallRow = {
    at: string;
    direction: string;
    durationSec: number;
    phone: string | null;
    orderNumber: string | null;
    orderGuessed: boolean;
    answered: boolean;
    recordingUrl: string | null;
};

/** Звонки дня строками, у каждого разговора — запись. Общая для «Моего дня» и разбора дня. `timeZone` — чьи часы; без него — часы компьютера. */
export default function DayCallsTable({ calls, timeZone }: { calls: DayCallRow[]; timeZone?: string }) {
    const hhmm = (at: string) => new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone });
    return (
        <table className="mt-2 w-full border-collapse text-[11px]">
            <tbody>
                {calls.map((call, i) => (
                    <tr key={`${call.at}-${i}`} className="border-t border-gray-100 align-baseline">
                        <td className="py-1 pr-2 tabular-nums text-gray-900">{hhmm(call.at)}</td>
                        <td className="py-1 pr-2 text-gray-500">{call.direction}</td>
                        <td className="py-1 pr-2 tabular-nums text-gray-500">
                            {call.answered ? `${call.durationSec} сек` : 'не дозвонились'}
                        </td>
                        <td className="py-1 pr-2 tabular-nums text-gray-500">{call.phone ?? '—'}</td>
                        <td className="py-1 text-gray-900">
                            {call.orderNumber ? (
                                <>
                                    №<OrderNumberLink number={call.orderNumber} from="my-day" />
                                    {/* Номер, найденный по телефону клиента, — догадка, и она
                                        помечена: иначе человек примет её за установленную привязку. */}
                                    {call.orderGuessed && (
                                        <span className="ml-1 text-gray-400" title="Заказ найден по номеру телефона клиента: привязки разговора к заказу нет">
                                            по номеру
                                        </span>
                                    )}
                                </>
                            ) : (
                                <span className="text-gray-400">заказ не определён</span>
                            )}
                        </td>
                        <td className="py-1 pl-2 whitespace-nowrap">
                            {call.answered ? <CallRecordingButton url={call.recordingUrl} /> : null}
                        </td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}
