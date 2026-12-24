import {
  redis,
  subscriber,
  orderChannel,
  orderChannelPattern,
} from '../redis/client.js';

// Map<orderId, Set<express.Response>>
const clientsByOrder = new Map();
let isSubscribed = false;
let heartbeatTimer = null;

function extractOrderIdFromChannel(channel) {
  const match = /^order:([^:]+):events$/.exec(channel);
  return match ? match[1] : null;
}

function formatSseMessage(eventName, payload) {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function fanOut(orderId, rawMessage) {
  const clients = clientsByOrder.get(orderId);
  if (!clients || clients.size === 0) return;

  let parsed;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    parsed = { event: 'message', order_id: orderId, data: { raw: rawMessage } };
  }

  const eventName = parsed.event || 'order_event';
  const frame = formatSseMessage(eventName, parsed);

  for (const res of clients) {
    if (!res.writableEnded) {
      res.write(frame);
    } else {
      clients.delete(res);
    }
  }

  if (clients.size === 0) {
    clientsByOrder.delete(orderId);
  }
}

export async function initTrackingSubscriber() {
  if (isSubscribed) return;

  await new Promise((resolve, reject) => {
    subscriber.psubscribe(orderChannelPattern(), (err, count) => {
      if (err) {
        console.error('Failed to psubscribe order event channels:', err.message);
        return reject(err);
      }
      console.log(`Tracking Pub/Sub subscribed to ${orderChannelPattern()} (patterns: ${count}).`);
      resolve();
    });
  });

  subscriber.on('pmessage', (pattern, channel, message) => {
    const orderId = extractOrderIdFromChannel(channel);
    if (!orderId) return;
    fanOut(orderId, message);
  });

  // Heartbeat keeps free-tier proxies from closing idle SSE streams
  heartbeatTimer = setInterval(() => {
    for (const [orderId, clients] of clientsByOrder.entries()) {
      for (const res of clients) {
        if (res.writableEnded) {
          clients.delete(res);
        } else {
          res.write(': heartbeat\n\n');
        }
      }
      if (clients.size === 0) {
        clientsByOrder.delete(orderId);
      }
    }
  }, 20000);
  heartbeatTimer.unref?.();

  isSubscribed = true;
}

export function addSseClient(orderId, res) {
  let clients = clientsByOrder.get(orderId);
  if (!clients) {
    clients = new Set();
    clientsByOrder.set(orderId, clients);
  }
  clients.add(res);

  return function removeSseClient() {
    const set = clientsByOrder.get(orderId);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) {
      clientsByOrder.delete(orderId);
    }
  };
}

export async function publishOrderEvent(orderId, event, data) {
  const message = JSON.stringify({
    event,
    order_id: orderId,
    timestamp: new Date().toISOString(),
    data,
  });
  await redis.publish(orderChannel(orderId), message);
}

export function getSubscriberStats() {
  let totalConnections = 0;
  for (const set of clientsByOrder.values()) {
    totalConnections += set.size;
  }
  return {
    subscribed: isSubscribed,
    activeOrders: clientsByOrder.size,
    activeSseConnections: totalConnections,
  };
}

export function stopTrackingSubscriber() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  for (const clients of clientsByOrder.values()) {
    for (const res of clients) {
      if (!res.writableEnded) {
        res.end();
      }
    }
  }
  clientsByOrder.clear();
  isSubscribed = false;
}
