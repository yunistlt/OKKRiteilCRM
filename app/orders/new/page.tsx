import { Suspense } from 'react';
import { getSession } from '@/lib/auth';
import { isClientDevRole } from '@/lib/sales-roles';
import ClientDevOrderForm from '@/app/components/ClientDevOrderForm';
import NewOrderForm from '@/app/components/NewOrderForm';

export const dynamic = 'force-dynamic';

export default async function NewOrderPage() {
    const session = await getSession();
    // Форма читает ?client= — заказ из карточки клиента. Менеджер по развитию
    // пишет только потребность — у него своя короткая форма.
    return (
        <Suspense fallback={null}>
            {isClientDevRole(session?.user?.role) ? <ClientDevOrderForm /> : <NewOrderForm />}
        </Suspense>
    );
}
