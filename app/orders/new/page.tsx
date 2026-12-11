import { Suspense } from 'react';
import NewOrderForm from '@/app/components/NewOrderForm';

export const dynamic = 'force-dynamic';

export default function NewOrderPage() {
    // Форма читает ?client= — заказ из карточки клиента.
    return (
        <Suspense fallback={null}>
            <NewOrderForm />
        </Suspense>
    );
}
