import { Queue } from 'bullmq';
import { bullConnection } from '../redis/client.js';
import { env } from '../config/env.js';

export const DISPATCH_QUEUE_NAME = process.env.DISPATCH_QUEUE_NAME || 'order-dispatch';

export const dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
  connection: bullConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
    removeOnComplete: 500,
    removeOnFail: 500,
  },
});

// Enqueue dispatch job (deterministic jobId stops duplicate triggers)
export async function enqueueOrderDispatch(
  orderId,
  { excludedRiderIds = [], delayMs = 0, jobId = null } = {}
) {
  const effectiveJobId = jobId || `dispatch-${orderId}`;
  return dispatchQueue.add(
    'dispatch-order',
    { orderId, excludedRiderIds },
    {
      jobId: effectiveJobId,
      delay: delayMs,
    }
  );
}

// Enqueue delayed timeout check for a PENDING rider offer
export async function enqueueOfferTimeout(
  { offerId, orderId, riderId, excludedRiderIds = [] },
  delayMs
) {
  return dispatchQueue.add(
    'offer-timeout',
    { offerId, orderId, riderId, excludedRiderIds },
    {
      jobId: `offer-timeout-${offerId}`,
      delay: delayMs,
    }
  );
}

// Schedule periodic cleanup job removing silent (>60s) riders from riders:geo
export async function scheduleStaleRiderSweep() {
  return dispatchQueue.add(
    'sweep-stale-riders',
    {},
    {
      jobId: 'sweep-stale-riders-repeatable',
      repeat: { every: env.RIDER_SWEEP_INTERVAL_MS },
      removeOnComplete: 10,
      removeOnFail: 20,
    }
  );
}

export async function closeDispatchQueue() {
  await dispatchQueue.close();
}
