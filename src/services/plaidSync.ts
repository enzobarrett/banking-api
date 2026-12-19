import { FastifyBaseLogger } from 'fastify';
import { PlaidClient, PlaidEnvironment, Plaid } from 'plaid';
import { Kysely, Transaction as KyselyTransaction, sql } from 'kysely';
import { db } from '../db';
import { DB } from '../db/types';
import { OVERLAY_RULES, SWEEP_RULES } from '../config/overlayRules';
import {
    forwardTransactionsToGnucash,
    modifyTransactionsInGnucash,
    removeTransactionsFromGnucash,
} from './gnucashForwarder';

const plaidEnv =
    process.env.PLAID_ENV === 'production'
        ? PlaidEnvironment.Production
        : PlaidEnvironment.Sandbox;

// Automatically reads PLAID_CLIENT_ID and PLAID_SECRET from process.env
const plaidClient = new PlaidClient({
    environment: plaidEnv,
});

/**
 * Adjusts a single named virtual overlay balance by `delta` (+ adds, - subtracts).
 */
async function adjustSingleOverlay(
    trx: KyselyTransaction<DB> | Kysely<DB>,
    accountId: number,
    overlayName: string,
    delta: number
) {
    if (delta === 0) return;

    await trx
        .insertInto('account_overlays')
        .values({
            account_id: accountId,
            name: overlayName,
            amount: delta.toFixed(2),
            updated_at: new Date(),
        })
        .onConflict((oc) =>
            oc.columns(['account_id', 'name']).doUpdateSet({
                amount: sql`account_overlays.amount + ${delta.toFixed(2)}::numeric`,
                updated_at: new Date(),
            })
        )
        .execute();
}

/**
 * Returns the matching sweep overlay name if the transaction is an outflow matching SWEEP_RULES.
 */
function getMatchingSweepOverlay(
    amount: number,
    name: string,
    merchantName: string | null | undefined
): string | null {
    // Plaid: positive amount = withdrawal / transfer out
    if (amount <= 0) return null;

    const haystack = `${merchantName ?? ''} ${name}`;
    const rule = SWEEP_RULES.find((r) => r.pattern.test(haystack));
    return rule ? rule.overlayName : null;
}

/**
 * Adjusts overlay balances for an account by a positive (allocate) or negative (reverse) deposit delta.
 */
async function applyOverlayDelta(
    trx: KyselyTransaction<DB> | Kysely<DB>,
    accountId: number,
    depositDelta: number
) {
    if (depositDelta === 0) return;

    for (const rule of OVERLAY_RULES) {
        const allocation = Number((depositDelta * rule.percentage).toFixed(2));
        if (allocation === 0) continue;

        await adjustSingleOverlay(trx, accountId, rule.name, allocation);
    }
}

export async function syncAllPlaidItems(log: FastifyBaseLogger) {
    const items = await db.selectFrom('plaid_items').selectAll().execute();

    if (items.length === 0) {
        log.info('No Plaid items found in database to sync.');
        return;
    }

    for (const item of items) {
        try {
            await syncSingleItem(item.id, item.access_token, item.sync_cursor, log);
        } catch (err) {
            log.error({ err, itemId: item.item_id }, 'Failed to sync Plaid item');
        }
    }
}

async function syncSingleItem(
    plaidItemId: number,
    accessToken: string,
    initialCursor: string | null,
    log: FastifyBaseLogger
) {
    let cursor = initialCursor ?? undefined;
    let hasMore = true;

    const added: Plaid.Transaction[] = [];
    const modified: Plaid.Transaction[] = [];
    const removedIds: string[] = [];
    const latestAccounts = new Map<string, Plaid.AccountBase>();

    // 1. Fetch all available pages from Plaid /transactions/sync
    while (hasMore) {
        const data = await plaidClient.transactions.sync({
            access_token: accessToken,
            cursor,
        });

        added.push(...data.added);
        modified.push(...data.modified);
        removedIds.push(...data.removed.map((r) => r.transaction_id));

        for (const acc of data.accounts) {
            latestAccounts.set(acc.account_id, acc);
        }

        hasMore = data.has_more;
        cursor = data.next_cursor;
    }

    const addedIds: string[] = [];
    const amountChangedIds: string[] = [];

    // 2. Apply account updates, transactions, overlay rules, and cursor atomically
    await db.transaction().execute(async (trx) => {
        const accountIdMap = new Map<string, number>();

        for (const acc of latestAccounts.values()) {
            const upserted = await trx
                .insertInto('accounts')
                .values({
                    plaid_item_id: plaidItemId,
                    plaid_account_id: acc.account_id,
                    name: acc.name,
                    official_name: acc.official_name ?? null,
                    mask: acc.mask ?? null,
                    type: acc.type,
                    subtype: acc.subtype ?? null,
                    available_balance: (acc.balances.available ?? acc.balances.current ?? 0).toFixed(2),
                    current_balance: (acc.balances.current ?? 0).toFixed(2),
                    iso_currency_code: acc.balances.iso_currency_code ?? 'USD',
                    updated_at: new Date(),
                })
                .onConflict((oc) =>
                    oc.column('plaid_account_id').doUpdateSet({
                        name: acc.name,
                        available_balance: (acc.balances.available ?? acc.balances.current ?? 0).toFixed(2),
                        current_balance: (acc.balances.current ?? 0).toFixed(2),
                        updated_at: new Date(),
                    })
                )
                .returning(['id', 'plaid_account_id'])
                .executeTakeFirstOrThrow();

            accountIdMap.set(upserted.plaid_account_id, upserted.id);
        }

        // A. Process removed transactions FIRST (reverses deposits and sweep subtractions)
        if (removedIds.length > 0) {
            const existingRemoved = await trx
                .selectFrom('transactions')
                .select(['account_id', 'amount', 'name', 'merchant_name', 'is_allocated'])
                .where('plaid_transaction_id', 'in', removedIds)
                .execute();

            for (const oldTx of existingRemoved) {
                const oldAmt = Number(oldTx.amount);
                if (oldTx.is_allocated) {
                    await applyOverlayDelta(trx, oldTx.account_id, -Math.abs(oldAmt));
                }
                const oldSweep = getMatchingSweepOverlay(oldAmt, oldTx.name, oldTx.merchant_name);
                if (oldSweep) {
                    await adjustSingleOverlay(trx, oldTx.account_id, oldSweep, Math.abs(oldAmt));
                }
            }

            await trx
                .deleteFrom('transactions')
                .where('plaid_transaction_id', 'in', removedIds)
                .execute();
        }

        // B. Process newly added transactions (allocates deposits and subtracts matching sweeps)
        for (const tx of added) {
            const internalAccountId = accountIdMap.get(tx.account_id);
            if (!internalAccountId) continue;

            const isDeposit = tx.amount < 0;

            const inserted = await trx
                .insertInto('transactions')
                .values({
                    account_id: internalAccountId,
                    plaid_transaction_id: tx.transaction_id,
                    amount: tx.amount.toFixed(2),
                    date: new Date(tx.date),
                    name: tx.name,
                    merchant_name: tx.merchant_name ?? null,
                    pending: tx.pending,
                    category_primary: tx.personal_finance_category?.primary ?? null,
                    category_detailed: tx.personal_finance_category?.detailed ?? null,
                    is_allocated: isDeposit,
                    updated_at: new Date(),
                })
                .onConflict((oc) => oc.column('plaid_transaction_id').doNothing())
                .returning('id')
                .executeTakeFirst();

            if (inserted) {
                addedIds.push(tx.transaction_id);
                if (isDeposit) {
                    await applyOverlayDelta(trx, internalAccountId, Math.abs(tx.amount));
                }
                const sweepOverlay = getMatchingSweepOverlay(tx.amount, tx.name, tx.merchant_name);
                if (sweepOverlay) {
                    await adjustSingleOverlay(trx, internalAccountId, sweepOverlay, -Math.abs(tx.amount));
                }
            }
        }

        // C. Process modified transactions (reverses old allocation/sweep if needed, applies new)
        for (const tx of modified) {
            const existing = await trx
                .selectFrom('transactions')
                .select(['id', 'account_id', 'amount', 'name', 'merchant_name', 'is_allocated'])
                .where('plaid_transaction_id', '=', tx.transaction_id)
                .executeTakeFirst();

            if (!existing) continue;

            const oldAmt = Number(existing.amount);
            if (existing.is_allocated) {
                await applyOverlayDelta(trx, existing.account_id, -Math.abs(oldAmt));
            }
            const oldSweep = getMatchingSweepOverlay(oldAmt, existing.name, existing.merchant_name);
            if (oldSweep) {
                await adjustSingleOverlay(trx, existing.account_id, oldSweep, Math.abs(oldAmt));
            }

            const isDeposit = tx.amount < 0;
            if (isDeposit) {
                await applyOverlayDelta(trx, existing.account_id, Math.abs(tx.amount));
            }
            const newSweep = getMatchingSweepOverlay(tx.amount, tx.name, tx.merchant_name);
            if (newSweep) {
                await adjustSingleOverlay(trx, existing.account_id, newSweep, -Math.abs(tx.amount));
            }

            if (Math.round(oldAmt * 100) !== Math.round(tx.amount * 100)) {
                amountChangedIds.push(tx.transaction_id);
            }

            await trx
                .updateTable('transactions')
                .set({
                    amount: tx.amount.toFixed(2),
                    date: new Date(tx.date),
                    name: tx.name,
                    merchant_name: tx.merchant_name ?? null,
                    pending: tx.pending,
                    category_primary: tx.personal_finance_category?.primary ?? null,
                    category_detailed: tx.personal_finance_category?.detailed ?? null,
                    is_allocated: isDeposit,
                    updated_at: new Date(),
                })
                .where('id', '=', existing.id)
                .execute();
        }

        // D. Save the updated sync cursor
        if (cursor) {
            await trx
                .updateTable('plaid_items')
                .set({
                    sync_cursor: cursor,
                    last_synced_at: new Date(),
                })
                .where('id', '=', plaidItemId)
                .execute();
        }
    });

    // 3. Forward newly synced, modified, and removed transactions to gnucash-api
    await forwardTransactionsToGnucash(log, addedIds);
    await modifyTransactionsInGnucash(log, amountChangedIds);
    await removeTransactionsFromGnucash(log, removedIds);

    log.info(
        {
            plaidItemId,
            added: added.length,
            modified: modified.length,
            removed: removedIds.length,
        },
        'Plaid sync completed'
    );
}
