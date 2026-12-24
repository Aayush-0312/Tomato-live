import Redis from 'ioredis';
import { env } from '../config/env.js';

// Shared Redis key helpers (exact contract keys)
export function riderGeoKey() {
  return 'riders:geo';
}

export function riderAliveKey(riderId) {
  return `rider:alive:${riderId}`;
}

export function riderLocKey(riderId) {
  return `rider:loc:${riderId}`;
}

export function riderActiveOrdersKey(riderId) {
  return `rider:active_orders:${riderId}`;
}

export function orderChannel(orderId) {
  return `order:${orderId}:events`;
}

export function orderChannelPattern() {
  return 'order:*:events';
}

function buildRedisOptions(overrides = {}) {
  const useTls = env.REDIS_URL.startsWith('rediss://');
  return {
    ...(useTls ? { tls: {} } : {}),
    retryStrategy(times) {
      return Math.min(times * 200, 2000);
    },
    ...overrides,
  };
}

// 1. General Redis client for commands (GEO, TTL, SET, HSET, GET, PUBLISH)
export function createRedisClient(name = 'commands') {
  const client = new Redis(env.REDIS_URL, buildRedisOptions());
  client.on('error', (err) => {
    console.error(`[redis:${name}] error:`, err.message);
  });
  return client;
}

// 2. BullMQ connection (maxRetriesPerRequest MUST be null for BullMQ workers)
export function createBullMQConnection(name = 'bullmq') {
  const client = new Redis(
    env.REDIS_URL,
    buildRedisOptions({
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    })
  );
  client.on('error', (err) => {
    console.error(`[redis:${name}] error:`, err.message);
  });
  return client;
}

// Separate singleton connections used by the app runtime
export const redis = createRedisClient('commands');
export const bullConnection = createBullMQConnection('bullmq-queue');
export const bullWorkerConnection = createBullMQConnection('bullmq-worker');
export const subscriber = createRedisClient('pubsub-subscriber');

export async function checkRedis() {
  return redis.ping();
}

export async function closeRedisConnections() {
  const clients = [subscriber, bullWorkerConnection, bullConnection, redis];
  await Promise.allSettled(
    clients.map(async (client) => {
      if (client.status !== 'end') {
        await client.quit();
      }
    })
  );
}
