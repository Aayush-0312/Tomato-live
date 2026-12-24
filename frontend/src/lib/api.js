// API helper reading VITE_API_URL (default http://localhost:3000)
const rawBaseUrl = import.meta.env.VITE_API_URL || 'http://localhost:3000';
export const API_URL = rawBaseUrl.replace(/\/+$/, '');

export function formatInr(value) {
  const num = Number(value || 0);
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: num % 1 === 0 ? 0 : 2,
  }).format(num);
}

export function shortId(id) {
  if (!id || typeof id !== 'string') return '—';
  return id.length > 10 ? `${id.slice(0, 8)}…` : id;
}

export function makeIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `order-${crypto.randomUUID()}`;
  }
  return `order-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

// Performs fetch against backend and logs every API call/error into the Activity Log
export async function apiRequest(
  path,
  { method = 'GET', token = null, body = undefined, headers = {}, onLog = null, signal = undefined } = {}
) {
  const url = `${API_URL}${path}`;
  const reqHeaders = { ...headers };

  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }

  let payload;
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const startedAt = performance.now();
  let res;
  let data = null;

  try {
    res = await fetch(url, {
      method,
      headers: reqHeaders,
      body: payload,
      signal,
    });
    const text = await res.text();
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
  } catch (networkErr) {
    const latencyMs = Math.round(performance.now() - startedAt);
    if (onLog) {
      onLog({
        kind: 'error',
        source: 'API',
        title: `${method} ${path} (Network Error)`,
        status: 0,
        latencyMs,
        payload: { message: networkErr.message },
      });
    }
    const err = new Error(networkErr.message || 'Network error while contacting backend.');
    err.status = 0;
    err.code = 'NETWORK_ERROR';
    err.data = null;
    throw err;
  }

  const latencyMs = Math.round(performance.now() - startedAt);
  if (onLog) {
    onLog({
      kind: res.ok ? 'api' : 'error',
      source: 'API',
      title: `${method} ${path}`,
      status: res.status,
      latencyMs,
      payload: data,
    });
  }

  if (!res.ok) {
    const apiErr = data?.error || {};
    const err = new Error(apiErr.message || `Request failed with status ${res.status}.`);
    err.status = res.status;
    err.code = apiErr.code || `HTTP_${res.status}`;
    err.details = apiErr.details || null;
    err.data = data;
    throw err;
  }

  return { status: res.status, data, latencyMs };
}
