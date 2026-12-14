// src/routes/accounts.ts
import { FastifyInstance } from 'fastify';
import { db } from '../db';
import { syncAllPlaidItems } from '../services/plaidSync';

export async function accountRoutes(app: FastifyInstance) {
    // GET /api/accounts/:id -> Uses Plaid's string plaid_account_id
    app.get<{ Params: { id: string } }>('/accounts/:id', async (request, reply) => {
        const plaidAccountId = request.params.id;

        const account = await db
            .selectFrom('accounts')
            .select(['id', 'available_balance'])
            .where('plaid_account_id', '=', plaidAccountId)
            .executeTakeFirst();

        if (!account) {
            return reply.code(404).send({ error: 'Account not found' });
        }

        const overlays = await db
            .selectFrom('account_overlays')
            .select(['name', 'amount'])
            .where('account_id', '=', account.id)
            .orderBy('id', 'asc')
            .execute();

        const availableBalance = Number(account.available_balance);
        const totalAllocated = overlays.reduce((sum, row) => sum + Number(row.amount), 0);
        const unallocatedBalance = Number((availableBalance - totalAllocated).toFixed(2));

        return [
            { name: 'Balance', value: unallocatedBalance },
            ...overlays.map((row) => ({
                name: row.name,
                value: Number(row.amount),
            })),
        ];
    });

    // POST /api/plaid/sync -> Manual sync trigger
    app.post('/plaid/sync', async (_request, reply) => {
        await syncAllPlaidItems(app.log);
        return reply.send({ status: 'ok' });
    });
}
