import { env } from './config/env.js';
import { runMigrations } from './db/migrate.js';
import { checkDatabase, closePool } from './db/pool.js';
import { checkRedis, closeRedisConnections } from './redis/client.js';
import {
  closeDispatchQueue,
  scheduleStaleRiderSweep,
} from './queues/dispatch.queue.js';
import {
  startDispatchWorker,
  stopDispatchWorker,
} from './workers/dispatch.worker.js';
import {
  initTrackingSubscriber,
  stopTrackingSubscriber,
} from './realtime/tracking.pubsub.js';
import { createApp } from './app.js';

let server = null;
let shuttingDown = false;

async function startServer() {
  // 1. Verify PostgreSQL and apply idempotent schema migrations
  await checkDatabase();
  await runMigrations();

  // 2. Verify Redis connection
  const pong = await checkRedis();
  console.log(`Redis connected (${pong}).`);

  // 3. Start shared Redis Pub/Sub subscriber for SSE fan-out
  await initTrackingSubscriber();

  // 4. Start BullMQ dispatch worker & periodic stale-rider sweep in the same Node process
  startDispatchWorker();
  await scheduleStaleRiderSweep();
  console.log('BullMQ dispatch worker and stale-rider sweep started.');

  // 5. Boot HTTP API server
  const app = createApp();
  server = app.listen(env.PORT, () => {
    console.log(
      `Tomato Live server listening on http://localhost:${env.PORT} (${env.NODE_ENV})`
    );
    console.log(`Swagger docs available at http://localhost:${env.PORT}/docs`);
  });
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}. Shutting down gracefully...`);

  try {
    stopTrackingSubscriber();

    if (server) {
      await new Promise((resolve) => server.close(resolve));
      console.log('HTTP server closed.');
    }

    await stopDispatchWorker();
    await closeDispatchQueue();
    await closeRedisConnections();
    await closePool();

    console.log('Shutdown complete.');
    process.exit(0);
  } catch (err) {
    console.error('Error during shutdown:', err.message);
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startServer().catch(async (err) => {
  console.error('Failed to start Tomato Live server:', err);
  await closeRedisConnections().catch(() => {});
  await closePool().catch(() => {});
  process.exit(1);
});
