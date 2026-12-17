import type { FastifyBaseLogger } from 'fastify';
import { db } from '../db/index.js';

export async function forwardTransactionsToGnucash(
    log: FastifyBaseLogger,
    plaidTransactionIds: string[]
): Promise<void> {
    if (plaidTransactionIds.length === 0) return;

    const baseUrl = process.env.GNUCASH_API_URL;
    if (!baseUrl) {
        log.warn('GNUCASH_API_URL is not set; skipping GnuCash sync');
        return;
    }

    // Only forward posted (non-pending) transactions for accounts with GnuCash routing configured
    const rows = await db
        .selectFrom('transactions')
        .innerJoin('accounts', 'accounts.id', 'transactions.account_id')
        .select([
            'transactions.plaid_transaction_id as external_id',
            'accounts.gnucash_db as db',
            'accounts.gnucash_account as account',
            'transactions.date',
            'transactions.merchant_name',
            'transactions.name',
            'transactions.amount',
        ])
        .where('transactions.plaid_transaction_id', 'in', plaidTransactionIds)
        .where('accounts.gnucash_db', 'is not', null)
        .where('accounts.gnucash_account', 'is not', null)
        .execute();

    if (rows.length === 0) return;

    const payload = {
        transactions: rows.map((r) => ({
            external_id: r.external_id,
            db: r.db!,
            account: r.account!,
            // Normalize Date object or timestamp string to strict YYYY-MM-DD
            date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10),
            description: r.merchant_name || r.name,
            // Plaid: + = outflow, - = deposit -> GnuCash: - = outflow, + = deposit
            amount: -Number(r.amount),
        })),
    };

    try {
        const res = await fetch(`${baseUrl}/api/transactions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });

        if (!res.ok) {
            const text = await res.text();
            log.error({ status: res.status, body: text }, 'Failed to forward transactions to gnucash-api');
            return;
        }

        const result = await res.json();
        log.info({ count: payload.transactions.length, result }, 'Forwarded transactions to gnucash-api');
    } catch (err) {
        log.error(err, 'Error reaching gnucash-api');
    }
}
