import type { FastifyBaseLogger } from 'fastify';
import { db } from '../db';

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
            date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10),
            description: r.merchant_name || r.name,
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
            log.error({ status: res.status, body: await res.text() }, 'Failed to POST transactions to gnucash-api');
            return;
        }

        log.info({ count: payload.transactions.length, result: await res.json() }, 'Forwarded added transactions to gnucash-api');
    } catch (err) {
        log.error(err, 'Error reaching gnucash-api (POST)');
    }
}

export async function modifyTransactionsInGnucash(
    log: FastifyBaseLogger,
    plaidTransactionIds: string[]
): Promise<void> {
    if (plaidTransactionIds.length === 0) return;

    const baseUrl = process.env.GNUCASH_API_URL;
    if (!baseUrl) return;

    const rows = await db
        .selectFrom('transactions')
        .innerJoin('accounts', 'accounts.id', 'transactions.account_id')
        .select([
            'transactions.plaid_transaction_id as external_id',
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
            date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10),
            description: r.merchant_name || r.name,
            amount: -Number(r.amount),
        })),
    };

    try {
        const res = await fetch(`${baseUrl}/api/transactions`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });

        if (!res.ok) {
            log.error({ status: res.status, body: await res.text() }, 'Failed to PATCH transactions in gnucash-api');
            return;
        }

        log.info({ count: payload.transactions.length, result: await res.json() }, 'Modified transactions in gnucash-api');
    } catch (err) {
        log.error(err, 'Error reaching gnucash-api (PATCH)');
    }
}

export async function removeTransactionsFromGnucash(
    log: FastifyBaseLogger,
    plaidTransactionIds: string[]
): Promise<void> {
    if (plaidTransactionIds.length === 0) return;

    const baseUrl = process.env.GNUCASH_API_URL;
    if (!baseUrl) return;

    try {
        const res = await fetch(`${baseUrl}/api/transactions`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ external_ids: plaidTransactionIds }),
        });

        if (!res.ok) {
            log.error({ status: res.status, body: await res.text() }, 'Failed to DELETE transactions in gnucash-api');
            return;
        }

        log.info({ count: plaidTransactionIds.length, result: await res.json() }, 'Removed transactions from gnucash-api');
    } catch (err) {
        log.error(err, 'Error reaching gnucash-api (DELETE)');
    }
}
