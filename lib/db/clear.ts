import { Pool } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { buildPoolConfig } from './connection-config.js';
import * as readline from 'node:readline';
import {
    analysisResults,
    trades,
    tradeAudit,
    pendingOrders,
    positions,
    watchlist,
    analysisModelConfig,
    notificationConfig,
    config,
    orderTracking,
    manualOrders,
    conditionalOrders,
    cronRuns,
    cronDecisions,
} from './schema.js';

async function confirm(message: string): Promise<boolean> {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => {
        rl.question(message, (answer) => {
            rl.close();
            resolve(answer.toLowerCase() === 'y');
        });
    });
}

export async function clear() {
    if (!process.env.DATABASE_URL) {
        throw new Error('DATABASE_URL is required');
    }

    console.warn('\n⚠️  WARNING: This will DELETE ALL DATA from the database.');
    console.warn('   Tables: watchlist, analysis_model_config, analysis_results,');
    console.warn('           positions, trades, pending_orders, config, order_tracking,');
    console.warn('           notification_config, cron_runs, cron_decisions\n');

    const confirmed = await confirm('Are you sure? (Y/n): ');
    if (!confirmed) {
        console.log('Cancelled.');
        return;
    }

    const pool = new Pool(buildPoolConfig(process.env.DATABASE_URL));
    try {
        await deleteAll(drizzle(pool));
    } finally {
        // 풀이 열려 있으면 스크립트 프로세스가 끝나지 않는다.
        await pool.end();
    }

    console.log('\n✅ All tables cleared.');
}

async function deleteAll(db: NodePgDatabase) {
    const tablesToClear = [
        { table: cronDecisions, name: 'cron_decisions' },
        { table: cronRuns, name: 'cron_runs' },
        { table: analysisResults, name: 'analysis_results' },
        { table: tradeAudit, name: 'trade_audit' },
        { table: trades, name: 'trades' },
        { table: pendingOrders, name: 'pending_orders' },
        { table: orderTracking, name: 'order_tracking' },
        { table: manualOrders, name: 'manual_orders' },
        { table: conditionalOrders, name: 'conditional_orders' },
        { table: positions, name: 'positions' },
        { table: watchlist, name: 'watchlist' },
        { table: analysisModelConfig, name: 'analysis_model_config' },
        { table: notificationConfig, name: 'notification_config' },
        { table: config, name: 'config' },
    ] as const;

    for (const { table, name } of tablesToClear) {
        await db.delete(table);
        console.log(`  Cleared: ${name}`);
    }
}

if (process.argv[1]?.endsWith('clear.ts')) {
    clear().catch((err) => {
        console.error('Clear failed:', err);
        process.exit(1);
    });
}
