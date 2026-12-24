import { GoogleGenAI, Type } from '@google/genai';
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { redis, riderLocKey, riderAliveKey } from '../../redis/client.js';
import { calculateEtaMinutes } from '../orders/orders.service.js';

// Real DB/Redis tool 1: get_order_snapshot
export async function get_order_snapshot(orderId) {
  const res = await pool.query('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (res.rows.length === 0) return null;
  const o = res.rows[0];

  const offersRes = await pool.query(
    `SELECT status, COUNT(*)::int AS count
     FROM dispatch_offers
     WHERE order_id = $1
     GROUP BY status`,
    [orderId]
  );
  const offers = { PENDING: 0, ACCEPTED: 0, REJECTED: 0, EXPIRED: 0 };
  for (const row of offersRes.rows) {
    offers[row.status] = row.count;
  }

  return {
    id: o.id,
    status: o.status,
    dispatch_status: o.dispatch_status,
    delay_reason: o.delay_reason,
    payment_status: o.payment_status,
    total: Number(o.total),
    rider_id: o.rider_id,
    eta_minutes: o.eta_minutes,
    ready_at: o.ready_at,
    assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at,
    delivered_at: o.delivered_at,
    created_at: o.created_at,
    delivery_lat: o.delivery_lat,
    delivery_lng: o.delivery_lng,
    offers_summary: offers,
  };
}

// Real DB tool 2: get_order_timeline
export async function get_order_timeline(orderId) {
  const res = await pool.query(
    `SELECT from_status, to_status, actor_role, reason, created_at
     FROM order_status_history
     WHERE order_id = $1
     ORDER BY created_at ASC, id ASC
     LIMIT 30`,
    [orderId]
  );
  return res.rows;
}

// Real Redis tool 3: get_live_tracking
export async function get_live_tracking(orderSnapshot) {
  if (!orderSnapshot || !orderSnapshot.rider_id) {
    return {
      rider_assigned: false,
      rider_online: false,
      location: null,
      eta_minutes: orderSnapshot?.eta_minutes ?? null,
    };
  }

  const riderId = orderSnapshot.rider_id;
  const [alive, loc] = await Promise.all([
    redis.exists(riderAliveKey(riderId)),
    redis.hgetall(riderLocKey(riderId)),
  ]);

  let location = null;
  let eta_minutes = orderSnapshot.eta_minutes ?? null;
  if (loc && loc.lat && loc.lng) {
    location = {
      lat: Number(loc.lat),
      lng: Number(loc.lng),
      updated_at: loc.updated_at || null,
    };
    eta_minutes = calculateEtaMinutes(
      location.lat,
      location.lng,
      orderSnapshot.delivery_lat,
      orderSnapshot.delivery_lng
    );
  }

  return {
    rider_assigned: true,
    rider_online: alive === 1,
    location,
    eta_minutes,
  };
}

// Real deterministic tool 4: classify_delay_reason
export function classify_delay_reason(orderSnapshot, liveTracking = null) {
  if (!orderSnapshot) {
    return {
      reason: 'ORDER_NOT_FOUND',
      explanation: 'No order context was provided.',
      recommended_action: 'Provide a valid order_id so I can check live status.',
    };
  }

  const now = Date.now();
  const ageMin = Math.max(
    0,
    Math.floor((now - new Date(orderSnapshot.created_at).getTime()) / 60000)
  );
  const offers = orderSnapshot.offers_summary || {};

  if (orderSnapshot.delay_reason === 'NO_RIDER_AVAILABLE' || orderSnapshot.dispatch_status === 'ESCALATED_NO_RIDER') {
    return {
      reason: 'NO_RIDER_AVAILABLE',
      explanation: 'Dispatch reached the maximum wait window without a rider accepting.',
      recommended_action: 'Escalate to operations or cancel for a refund.',
    };
  }
  if (orderSnapshot.status === 'DELIVERED') {
    return {
      reason: 'ALREADY_DELIVERED',
      explanation: 'This order is already marked DELIVERED.',
      recommended_action: 'Contact support immediately if the order did not arrive.',
    };
  }
  if (orderSnapshot.status === 'CANCELLED') {
    return {
      reason: 'ORDER_CANCELLED',
      explanation: 'This order was cancelled.',
      recommended_action: 'Refund status follows your payment confirmation.',
    };
  }
  if (orderSnapshot.status === 'PLACED') {
    return {
      reason: 'PAYMENT_PENDING',
      explanation: 'Order is placed and awaiting confirmed payment webhook.',
      recommended_action: 'Complete payment or wait briefly for payment confirmation.',
    };
  }
  if (orderSnapshot.status === 'ACCEPTED') {
    return {
      reason: ageMin > 20 ? 'RESTAURANT_PREP_DELAY' : 'RESTAURANT_PREPARING',
      explanation: `Restaurant is preparing the order (${ageMin} min since placed).`,
      recommended_action: 'Rider dispatch starts automatically once marked READY.',
    };
  }
  if (orderSnapshot.status === 'READY' && !orderSnapshot.rider_id) {
    if ((offers.EXPIRED || 0) > 0 || (offers.REJECTED || 0) > 0) {
      return {
        reason: 'RIDER_REASSIGNMENT',
        explanation: `Dispatch is reassigning your order (${offers.EXPIRED || 0} expired, ${offers.REJECTED || 0} rejected offers).`,
        recommended_action: 'The queue is automatically offering the next nearest available rider.',
      };
    }
    return {
      reason: 'SEARCHING_FOR_RIDER',
      explanation: 'Order is READY and dispatch is searching nearby riders (5 km -> 10 km).',
      recommended_action: 'Keep tracking live updates for rider assignment.',
    };
  }
  if (orderSnapshot.status === 'READY' && orderSnapshot.rider_id) {
    return {
      reason: 'RIDER_EN_ROUTE_TO_PICKUP',
      explanation: liveTracking?.rider_online
        ? 'Your assigned rider is online and heading to the restaurant for pickup.'
        : 'A rider is assigned, though their latest location ping is older than 60s.',
      recommended_action: 'Watch the live tracking stream for pickup confirmation.',
    };
  }
  if (orderSnapshot.status === 'PICKED_UP') {
    const eta = liveTracking?.eta_minutes ?? orderSnapshot.eta_minutes;
    const overdue = eta && ageMin > eta;
    return {
      reason: overdue ? 'TRANSIT_DELAY' : 'ON_THE_WAY',
      explanation: overdue
        ? `Order is picked up and running past the ${eta}-minute estimate.`
        : `Order is picked up and on the way (ETA ~${eta ?? 'unknown'} min).`,
      recommended_action: 'Follow live rider updates on the tracking stream.',
    };
  }

  return {
    reason: 'NORMAL_PROGRESS',
    explanation: `Order status is ${orderSnapshot.status}.`,
    recommended_action: 'Monitor live updates on the order tracking endpoint.',
  };
}

// Keep alias for unit test compatibility
export function classifyOrderDelay(order, offersSummary = {}) {
  return classify_delay_reason({ ...order, offers_summary: offersSummary });
}

const SUPPORT_TOOL_DECLARATIONS = [
  {
    name: 'get_order_snapshot',
    description: 'Fetch verified live order status, dispatch_status, payment_status, total, and offer counts from PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: { order_id: { type: Type.STRING } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_timeline',
    description: 'Fetch chronological order status history events from PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: { order_id: { type: Type.STRING } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_live_tracking',
    description: 'Fetch live rider online heartbeat, coordinates, and calculated ETA from Redis.',
    parameters: {
      type: Type.OBJECT,
      properties: { order_id: { type: Type.STRING } },
      required: ['order_id'],
    },
  },
  {
    name: 'classify_delay_reason',
    description: 'Run deterministic delay classifier on the verified order snapshot and live tracking state.',
    parameters: {
      type: Type.OBJECT,
      properties: { order_id: { type: Type.STRING } },
      required: ['order_id'],
    },
  },
];

async function executeTool(name, fallbackOrderId, args = {}) {
  const targetId = args.order_id || fallbackOrderId;
  if (!targetId) return { error: 'No order_id supplied' };

  if (name === 'get_order_snapshot') {
    return (await get_order_snapshot(targetId)) || { error: 'Order not found' };
  }
  if (name === 'get_order_timeline') {
    return { timeline: await get_order_timeline(targetId) };
  }
  if (name === 'get_live_tracking') {
    const snap = await get_order_snapshot(targetId);
    return get_live_tracking(snap);
  }
  if (name === 'classify_delay_reason') {
    const snap = await get_order_snapshot(targetId);
    const live = await get_live_tracking(snap);
    return classify_delay_reason(snap, live);
  }
  return { error: `Unknown tool: ${name}` };
}

function buildFallbackAnswer(snapshot, live, diagnosis) {
  if (!snapshot) {
    return `${diagnosis.explanation} ${diagnosis.recommended_action}`;
  }
  const etaText = live?.eta_minutes != null ? `${live.eta_minutes} min` : 'pending';
  return (
    `Order ${snapshot.id} is currently ${snapshot.status} ` +
    `(dispatch: ${snapshot.dispatch_status}, payment: ${snapshot.payment_status}, ETA: ${etaText}). ` +
    `${diagnosis.explanation} Next step: ${diagnosis.recommended_action}`
  );
}

export async function answerSupportQuestion({ user, orderId, question }) {
  // Always load real DB/Redis facts first so even fallback is 100% grounded
  const snapshot = orderId ? await get_order_snapshot(orderId) : null;
  const timeline = orderId ? await get_order_timeline(orderId) : [];
  const live = await get_live_tracking(snapshot);
  const diagnosis = classify_delay_reason(snapshot, live);

  let answer = buildFallbackAnswer(snapshot, live, diagnosis);
  let aiFallback = true;
  let source = 'deterministic_fallback';

  if (env.GEMINI_API_KEY && orderId) {
    try {
      const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
      const contents = [
        {
          role: 'user',
          parts: [
            {
              text:
                `You are Tomato Live Order Support. Call the provided tools for order_id="${orderId}" ` +
                `before answering. Never invent status, ETA, refunds, or rider names.\n\n` +
                `Customer question: ${question}`,
            },
          ],
        },
      ];

      // Real multi-turn tool-calling loop (max 4 rounds)
      for (let round = 0; round < 4; round++) {
        const response = await ai.models.generateContent({
          model: env.GEMINI_MODEL,
          contents,
          config: {
            tools: [{ functionDeclarations: SUPPORT_TOOL_DECLARATIONS }],
            temperature: 0.1,
          },
        });

        const calls = response.functionCalls || [];
        if (calls.length === 0) {
          if (response.text && response.text.trim().length > 0) {
            answer = response.text.trim();
            aiFallback = false;
            source = env.GEMINI_MODEL;
          }
          break;
        }

        // Preserve model turn containing function calls
        const candidateParts = response.candidates?.[0]?.content?.parts || [];
        if (candidateParts.length > 0) {
          contents.push({ role: 'model', parts: candidateParts });
        }

        // Execute every requested real Postgres/Redis tool and return results
        const toolResponseParts = [];
        for (const call of calls) {
          const toolResult = await executeTool(call.name, orderId, call.args || {});
          toolResponseParts.push({
            functionResponse: {
              name: call.name,
              response: { result: toolResult },
            },
          });
        }
        contents.push({ role: 'user', parts: toolResponseParts });
      }
    } catch (err) {
      console.warn('[support] Gemini tool loop failed, using DB fallback:', err.message);
      aiFallback = true;
      source = 'deterministic_fallback';
    }
  }

  await pool
    .query(
      `INSERT INTO support_queries (order_id, user_id, question, delay_reason, ai_fallback, source, answer)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        snapshot?.id || null,
        user?.id || null,
        question,
        diagnosis.reason,
        aiFallback,
        source,
        answer,
      ]
    )
    .catch(() => {});

  return {
    order_id: snapshot?.id || null,
    delay_reason: diagnosis.reason,
    explanation: diagnosis.explanation,
    recommended_action: diagnosis.recommended_action,
    answer,
    ai_fallback: aiFallback,
    source,
    snapshot,
    live_tracking: live,
    timeline,
  };
}
