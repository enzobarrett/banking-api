// src/server.ts
import Fastify from 'fastify';
import { runMigrations } from './db/migrate';
import { db } from './db';
import { healthRoutes } from './routes/health';
import { accountRoutes } from './routes/accounts';
import { syncAllPlaidItems } from './services/plaidSync';

const fastify = Fastify({ logger: true });

let syncTimer: NodeJS.Timeout | undefined;

// Register all API routes under /api
fastify.register(
    async (api) => {
      api.register(healthRoutes);
      api.register(accountRoutes);
    },
    { prefix: '/api' }
);

fastify.addHook('onReady', () => {
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

  syncAllPlaidItems(fastify.log).catch(fastify.log.error);

  syncTimer = setInterval(() => {
    syncAllPlaidItems(fastify.log).catch(fastify.log.error);
  }, SIX_HOURS_MS);
});

fastify.addHook('onClose', async () => {
  if (syncTimer) {
    clearInterval(syncTimer);
  }
  await db.destroy();
});

const closeGracefully = async (signal: string) => {
  fastify.log.info(`Received ${signal}, closing server...`);
  await fastify.close();
  process.exit(0);
};

process.on('SIGINT', () => closeGracefully('SIGINT'));
process.on('SIGTERM', () => closeGracefully('SIGTERM'));

async function start() {
  try {
    fastify.log.info('Checking database migrations...');
    await runMigrations();
    fastify.log.info('Database schema is up to date.');

    const port = Number(process.env.PORT) || 3001;
    const host = process.env.HOST || '127.0.0.1';
    await fastify.listen({ port, host });
  } catch (err) {
    fastify.log.error(err, 'Startup failed');
    process.exit(1);
  }
}

start();
