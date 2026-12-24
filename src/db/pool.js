import pg from 'pg';
import { env } from '../config/env.js';

const { Pool } = pg;

// Enable SSL automatically for Neon / production managed Postgres URLs
function shouldUseSsl(databaseUrl) {
  if (databaseUrl.includes('sslmode=require') || databaseUrl.includes('sslmode=verify-full')) {
    return true;
  }
  if (databaseUrl.includes('sslmode=disable')) {
    return false;
  }
  if (env.isProduction) {
    const isLocalHost =
      databaseUrl.includes('localhost') ||
      databaseUrl.includes('127.0.0.1') ||
      databaseUrl.includes('@postgres:');
    return !isLocalHost;
  }
  return false;
}

const useSsl = shouldUseSsl(env.DATABASE_URL);

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
});

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL pool error:', err.message);
});

// Helper for running multi-step work inside a single DB transaction
export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function checkDatabase() {
  const result = await pool.query('SELECT NOW() AS now');
  return result.rows[0].now;
}

export async function closePool() {
  await pool.end();
}
