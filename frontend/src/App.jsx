import { useCallback, useEffect, useRef, useState } from 'react';
import {
  UtensilsCrossed,
  ChefHat,
  Bike,
  Activity,
  Sparkles,
  LogIn,
  RotateCcw,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Radio,
  X,
} from 'lucide-react';
import CustomerTab from './components/CustomerTab.jsx';
import RestaurantTab from './components/RestaurantTab.jsx';
import RiderTab from './components/RiderTab.jsx';
import ActivityLogTab from './components/ActivityLogTab.jsx';
import AuthModal from './components/AuthModal.jsx';
import { API_URL, apiRequest, makeIdempotencyKey, shortId } from './lib/api.js';
import { DEMO_CENTER, moveTowards } from './lib/demoData.js';

const STORAGE_KEY = 'tomato_live_session_v1';

function loadStoredSession() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export default function App() {
  const initialSession = useRef(loadStoredSession()).current;

  const [tab, setTab] = useState('customer');
  const [health, setHealth] = useState({ status: 'waking', details: null, elapsed: 0 });
  const [seeding, setSeeding] = useState(false);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [toast, setToast] = useState(null);

  const [customer, setCustomer] = useState(initialSession?.customer || null);
  const [restaurant, setRestaurant] = useState(initialSession?.restaurant || null);
  const [riders, setRiders] = useState(initialSession?.riders || []);
  const [selectedRiderId, setSelectedRiderId] = useState(
    initialSession?.riders?.[0]?.id || ''
  );

  const [orders, setOrders] = useState([]);
  const [activeOrderId, setActiveOrderId] = useState(initialSession?.activeOrderId || '');
  const [idempotencyKey, setIdempotencyKey] = useState(() => makeIdempotencyKey());
  const [riderLocation, setRiderLocation] = useState(null);
  const [riderPositions, setRiderPositions] = useState({});
  const [liveEta, setLiveEta] = useState(null);
  const [sseState, setSseState] = useState('idle');
  const [logs, setLogs] = useState([]);

  // Rider Auto-Move is strictly OFF by default to conserve Upstash free-tier Redis commands
  const [autoMove, setAutoMove] = useState(false);
  const [autoMoveRiderId, setAutoMoveRiderId] = useState('');

  const toastTimerRef = useRef(null);
  const riderPositionsRef = useRef({});
  const activeOrderRef = useRef(null);
  const autoMoveIntervalRef = useRef(null);

  const activeOrder = orders.find((o) => o.id === activeOrderId) || orders[0] || null;

  useEffect(() => {
    activeOrderRef.current = activeOrder;
  }, [activeOrder]);

  useEffect(() => {
    riderPositionsRef.current = riderPositions;
  }, [riderPositions]);

  // Persist actors and active order in sessionStorage for smooth page reloads
  useEffect(() => {
    try {
      sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ customer, restaurant, riders, activeOrderId })
      );
    } catch {
      // ignore storage quota errors
    }
  }, [customer, restaurant, riders, activeOrderId]);

  const appendLog = useCallback((entry) => {
    const record = {
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      time: new Date().toLocaleTimeString(),
      ...entry,
    };
    setLogs((prev) => [record, ...prev].slice(0, 150));
  }, []);

  const notify = useCallback((tone, text) => {
    setToast({ tone, text });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 5000);
  }, []);

  // Cold-start friendly backend health check
  const checkHealth = useCallback(async (silent = false) => {
    try {
      const res = await fetch(`${API_URL}/health`);
      const data = await res.json().catch(() => null);
      if (res.ok && data?.status === 'ok') {
        setHealth((prev) => ({ status: 'ok', details: data, elapsed: prev.elapsed }));
        return true;
      }
      setHealth((prev) => ({ status: 'degraded', details: data, elapsed: prev.elapsed }));
      return false;
    } catch {
      if (!silent) {
        setHealth((prev) => ({ status: 'waking', details: null, elapsed: prev.elapsed }));
      }
      return false;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const startedAt = Date.now();
    const tick = setInterval(() => {
      if (!cancelled) {
        setHealth((prev) =>
          prev.status === 'ok'
            ? prev
            : { ...prev, elapsed: Math.floor((Date.now() - startedAt) / 1000) }
        );
      }
    }, 1000);

    let retryTimer = null;
    async function probe() {
      const ok = await checkHealth(true);
      if (!cancelled && !ok) {
        retryTimer = setTimeout(probe, 4000);
      }
    }
    probe();

    return () => {
      cancelled = true;
      clearInterval(tick);
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [checkHealth]);

  // Load customer's existing orders when session initializes
  useEffect(() => {
    if (!customer?.token) return;
    let cancelled = false;
    apiRequest('/api/orders', { token: customer.token })
      .then(({ data }) => {
        if (cancelled) return;
        const list = data?.orders || [];
        setOrders(list);
        if (list.length > 0) {
          setActiveOrderId((prev) => prev || list[0].id);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [customer?.token]);

  const patchOrder = useCallback((updated) => {
    if (!updated?.id) return;
    setOrders((prev) => {
      const exists = prev.some((o) => o.id === updated.id);
      if (!exists) return [updated, ...prev];
      return prev.map((o) => (o.id === updated.id ? { ...o, ...updated } : o));
    });
    if (updated.status === 'DELIVERED' || updated.status === 'CANCELLED') {
      setAutoMove(false);
    }
  }, []);

  // Load initial order snapshot (including live rider_location) when activeOrder changes
  useEffect(() => {
    if (!customer?.token || !activeOrder?.id) {
      setRiderLocation(null);
      setLiveEta(null);
      return;
    }
    apiRequest(`/api/orders/${activeOrder.id}`, { token: customer.token })
      .then(({ data }) => {
        patchOrder(data);
        if (data.rider_location) {
          setRiderLocation(data.rider_location);
        }
        if (data.eta_minutes != null) {
          setLiveEta(data.eta_minutes);
        }
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customer?.token, activeOrder?.id]);

  // Live SSE tracking stream stays open across all tabs
  useEffect(() => {
    if (!customer?.token || !activeOrder?.id) {
      setSseState('idle');
      return;
    }

    const sseUrl = `${API_URL}/api/orders/${activeOrder.id}/track?token=${encodeURIComponent(
      customer.token
    )}`;
    setSseState('connecting');
    const source = new EventSource(sseUrl);

    source.onopen = () => {
      setSseState('connected');
    };

    source.onerror = () => {
      setSseState('reconnecting');
    };

    const handleFrame = (eventName) => (event) => {
      let frame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        frame = { raw: event.data };
      }

      appendLog({
        kind: 'sse',
        source: 'SSE',
        title: `${eventName} · order ${shortId(frame?.order_id || activeOrder.id)}`,
        payload: frame,
      });

      const d = frame?.data || {};
      if (eventName === 'snapshot') {
        setOrders((prev) =>
          prev.map((o) =>
            o.id === activeOrder.id
              ? {
                  ...o,
                  status: d.status ?? o.status,
                  dispatch_status: d.dispatch_status ?? o.dispatch_status,
                  rider_id: d.rider_id ?? o.rider_id,
                  eta_minutes: d.eta_minutes ?? o.eta_minutes,
                }
              : o
          )
        );
        if (d.eta_minutes != null) setLiveEta(d.eta_minutes);
      } else if (eventName === 'status_update') {
        setOrders((prev) =>
          prev.map((o) =>
            o.id === activeOrder.id
              ? {
                  ...o,
                  status: d.status ?? o.status,
                  dispatch_status: d.dispatch_status ?? o.dispatch_status,
                  payment_status: d.payment_status ?? o.payment_status,
                  rider_id: d.rider_id !== undefined ? d.rider_id : o.rider_id,
                }
              : o
          )
        );
        if (d.status === 'DELIVERED' || d.status === 'CANCELLED') {
          setAutoMove(false);
        }
      } else if (eventName === 'rider_assigned') {
        setOrders((prev) =>
          prev.map((o) =>
            o.id === activeOrder.id
              ? {
                  ...o,
                  rider_id: d.rider_id ?? o.rider_id,
                  dispatch_status: d.dispatch_status || 'ASSIGNED',
                  eta_minutes: d.eta_minutes ?? o.eta_minutes,
                }
              : o
          )
        );
        if (d.eta_minutes != null) setLiveEta(d.eta_minutes);
      } else if (eventName === 'location_update') {
        if (typeof d.lat === 'number' && typeof d.lng === 'number') {
          setRiderLocation({
            lat: d.lat,
            lng: d.lng,
            updated_at: d.updated_at || new Date().toISOString(),
          });
        }
        if (d.eta_minutes != null) {
          setLiveEta(d.eta_minutes);
        }
      } else if (eventName === 'dispatch_alert') {
        setOrders((prev) =>
          prev.map((o) =>
            o.id === activeOrder.id
              ? {
                  ...o,
                  dispatch_status: d.dispatch_status || 'ESCALATED_NO_RIDER',
                  delay_reason: d.delay_reason || d.reason || o.delay_reason,
                }
              : o
          )
        );
      }
    };

    const eventNames = [
      'snapshot',
      'status_update',
      'rider_assigned',
      'location_update',
      'offer_rejected',
      'dispatch_alert',
    ];
    for (const name of eventNames) {
      source.addEventListener(name, handleFrame(name));
    }

    return () => {
      source.close();
      setSseState('idle');
    };
  }, [customer?.token, activeOrder?.id, appendLog]);

  // Seed 1 customer, 1 restaurant, and 2 riders matching scripts/simulate.js
  async function handleStartDemoActors() {
    setSeeding(true);
    try {
      const { data } = await apiRequest('/api/eval/actors', {
        method: 'POST',
        body: {
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: DEMO_CENTER,
          rider_capacity: 2,
        },
        onLog: appendLog,
      });

      const nextCustomer = data.customers?.[0] || null;
      const nextRestaurant = data.restaurants?.[0] || null;
      const nextRiders = (data.riders || []).map((r, idx) => ({
        ...r,
        label: `Demo Rider ${idx + 1}`,
      }));

      // Match backend jitter pattern around DEMO_CENTER
      const positions = {};
      nextRiders.forEach((r, i) => {
        positions[r.id] = {
          lat: DEMO_CENTER.lat + ((i % 7) - 3) * 0.0015,
          lng: DEMO_CENTER.lng + ((Math.floor(i / 7) % 7) - 3) * 0.0015,
        };
      });

      setCustomer(nextCustomer);
      setRestaurant(nextRestaurant);
      setRiders(nextRiders);
      setSelectedRiderId(nextRiders[0]?.id || '');
      setRiderPositions(positions);
      setOrders([]);
      setActiveOrderId('');
      setRiderLocation(null);
      setLiveEta(null);
      setAutoMove(false);
      setIdempotencyKey(makeIdempotencyKey());
      notify('success', 'Demo actors ready: 1 customer, 1 restaurant, and 2 riders seeded.');
    } catch (err) {
      notify('error', `${err.code}: ${err.message}`);
    } finally {
      setSeeding(false);
    }
  }

  function handleResetDemo() {
    setAutoMove(false);
    setCustomer(null);
    setRestaurant(null);
    setRiders([]);
    setSelectedRiderId('');
    setRiderPositions({});
    setOrders([]);
    setActiveOrderId('');
    setRiderLocation(null);
    setLiveEta(null);
    setIdempotencyKey(makeIdempotencyKey());
    sessionStorage.removeItem(STORAGE_KEY);
    notify('info', 'Demo session cleared.');
  }

  function handleAuthenticated(authPayload) {
    const user = authPayload?.user;
    const token = authPayload?.token;
    if (!user || !token) return;

    if (user.role === 'customer') {
      setCustomer({ id: user.id, token, label: user.name, email: user.email });
      setTab('customer');
    } else if (user.role === 'restaurant') {
      setRestaurant({ id: user.id, token, label: user.name, email: user.email });
      setTab('restaurant');
    } else if (user.role === 'rider') {
      const nextRider = {
        id: user.id,
        token,
        label: user.name,
        capacity: 2,
      };
      setRiders((prev) => [nextRider, ...prev.filter((r) => r.id !== user.id)]);
      setSelectedRiderId(user.id);
      setRiderPositions((prev) => ({
        ...prev,
        [user.id]: prev[user.id] || { ...DEMO_CENTER },
      }));
      setTab('rider');
    }
    notify('success', `Signed in as ${user.name} (${user.role}).`);
  }

  // Sends a single GPS ping along a straight line toward restaurant -> dropoff
  const sendRiderPing = useCallback(
    async (riderId) => {
      const targetRider = riders.find((r) => r.id === riderId);
      if (!targetRider?.token) return;

      const currentPos = riderPositionsRef.current[riderId] || { ...DEMO_CENTER };
      const order = activeOrderRef.current;

      let nextPos = currentPos;
      if (order && order.rider_id === riderId) {
        if (order.status === 'READY') {
          nextPos = moveTowards(currentPos, {
            lat: Number(order.pickup_lat),
            lng: Number(order.pickup_lng),
          });
        } else if (order.status === 'PICKED_UP') {
          nextPos = moveTowards(currentPos, {
            lat: Number(order.delivery_lat),
            lng: Number(order.delivery_lng),
          });
        } else if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
          setAutoMove(false);
          return;
        }
      }

      setRiderPositions((prev) => ({ ...prev, [riderId]: nextPos }));
      riderPositionsRef.current = { ...riderPositionsRef.current, [riderId]: nextPos };

      try {
        await apiRequest(`/api/riders/${riderId}/location`, {
          method: 'POST',
          token: targetRider.token,
          body: { lat: nextPos.lat, lng: nextPos.lng },
          onLog: appendLog,
        });
      } catch (err) {
        notify('error', `GPS ping failed (${err.code}): ${err.message}`);
        setAutoMove(false);
      }
    },
    [riders, appendLog, notify]
  );

  // Stop auto-move cleanly on toggle OFF, order completion, or unmount
  useEffect(() => {
    if (autoMoveIntervalRef.current) {
      clearInterval(autoMoveIntervalRef.current);
      autoMoveIntervalRef.current = null;
    }

    if (!autoMove || !autoMoveRiderId) return;

    sendRiderPing(autoMoveRiderId);
    autoMoveIntervalRef.current = setInterval(() => {
      const curOrder = activeOrderRef.current;
      if (
        curOrder &&
        curOrder.rider_id === autoMoveRiderId &&
        ['DELIVERED', 'CANCELLED'].includes(curOrder.status)
      ) {
        setAutoMove(false);
        return;
      }
      sendRiderPing(autoMoveRiderId);
    }, 5000);

    return () => {
      if (autoMoveIntervalRef.current) {
        clearInterval(autoMoveIntervalRef.current);
        autoMoveIntervalRef.current = null;
      }
    };
  }, [autoMove, autoMoveRiderId, sendRiderPing]);

  function handleToggleAutoMove(enabled, riderId) {
    setAutoMoveRiderId(riderId);
    setAutoMove(enabled);
    if (enabled) {
      notify('info', `Auto-Move started for rider ${shortId(riderId)} (5s GPS pings).`);
    } else {
      notify('info', 'Auto-Move stopped.');
    }
  }

  const tabs = [
    { id: 'customer', label: 'Customer', icon: UtensilsCrossed },
    { id: 'restaurant', label: 'Restaurant', icon: ChefHat },
    { id: 'rider', label: 'Rider', icon: Bike },
    { id: 'log', label: 'Activity Log', icon: Activity, badge: logs.length },
  ];

  return (
    <div className="min-h-screen bg-[#F8F9FA] text-slate-900">
      {/* Header */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="mx-auto max-w-7xl px-4 py-3 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-tomato-500 text-white shadow-sm">
                <UtensilsCrossed className="h-5 w-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-lg font-extrabold tracking-tight text-slate-900">
                    Tomato <span className="text-tomato-500">Live</span>
                  </h1>
                  <span className="hidden rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600 sm:inline">
                    Dispatch &amp; SSE Demo
                  </span>
                </div>
                <p className="truncate font-mono text-[10px] text-slate-400">{API_URL}</p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {autoMove && (
                <button
                  type="button"
                  onClick={() => setAutoMove(false)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-[11px] font-bold text-emerald-700"
                >
                  <Radio className="h-3 w-3 animate-pulse" />
                  GPS Auto-Move ON · Stop
                </button>
              )}

              {health.status === 'ok' ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-[11px] font-semibold text-emerald-700">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  API Healthy
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => checkHealth(false)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-[11px] font-semibold text-amber-800"
                >
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {health.status === 'degraded' ? 'Degraded' : 'Waking API…'}
                </button>
              )}

              <button
                type="button"
                onClick={handleStartDemoActors}
                disabled={seeding}
                className="inline-flex items-center gap-1.5 rounded-xl bg-tomato-500 px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-tomato-600 disabled:opacity-60"
              >
                <Sparkles className="h-3.5 w-3.5" />
                {seeding ? 'Seeding…' : 'Start Demo Actors'}
              </button>

              <button
                type="button"
                onClick={() => setAuthModalOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
              >
                <LogIn className="h-3.5 w-3.5" />
                Login
              </button>

              {(customer || restaurant || riders.length > 0) && (
                <button
                  type="button"
                  onClick={handleResetDemo}
                  className="rounded-xl border border-slate-200 bg-white p-2 text-slate-500 transition hover:bg-slate-50 hover:text-slate-900"
                  title="Reset demo session"
                  aria-label="Reset demo session"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Actor Session Strip */}
          {(customer || restaurant || riders.length > 0) && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2.5 text-[11px]">
              <span className="font-semibold text-slate-400">Active Actors:</span>
              {customer && (
                <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-slate-700">
                  Customer: {shortId(customer.id)}
                </span>
              )}
              {restaurant && (
                <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-mono text-indigo-700">
                  Restaurant: {shortId(restaurant.id)}
                </span>
              )}
              {riders.map((r, i) => (
                <span
                  key={r.id}
                  className="rounded-md bg-tomato-50 px-2 py-0.5 font-mono text-tomato-700"
                >
                  {r.label || `Rider ${i + 1}`}: {shortId(r.id)}
                </span>
              ))}
            </div>
          )}

          {/* Tabs */}
          <nav className="mt-3 flex gap-1 overflow-x-auto pb-0.5">
            {tabs.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={`inline-flex shrink-0 items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition ${
                    active
                      ? 'bg-slate-900 text-white shadow-sm'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{item.label}</span>
                  {item.badge > 0 && (
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                        active ? 'bg-tomato-500 text-white' : 'bg-slate-200 text-slate-700'
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {/* Cold-Start Banner */}
      {health.status !== 'ok' && (
        <div className="border-b border-amber-200 bg-amber-50">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs text-amber-900 sm:px-6">
            <div className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-amber-600" />
              <span className="font-semibold">
                {health.status === 'degraded'
                  ? 'Backend reported degraded status — checking Postgres/Redis...'
                  : `Waking up backend... (${health.elapsed}s elapsed — Render free tier cold starts may take ~30–60s)`}
              </span>
            </div>
            <button
              type="button"
              onClick={() => checkHealth(false)}
              className="rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
            >
              Retry Now
            </button>
          </div>
        </div>
      )}

      {/* Toast Notification */}
      {toast && (
        <div className="mx-auto max-w-7xl px-4 pt-4 sm:px-6">
          <div
            className={`flex items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs font-medium shadow-sm ${
              toast.tone === 'success'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : toast.tone === 'error'
                ? 'border-rose-200 bg-rose-50 text-rose-800'
                : 'border-sky-200 bg-sky-50 text-sky-800'
            }`}
          >
            <div className="flex items-center gap-2">
              {toast.tone === 'error' ? (
                <AlertCircle className="h-4 w-4 shrink-0" />
              ) : (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              )}
              <span>{toast.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setToast(null)}
              className="rounded p-0.5 hover:bg-black/5"
              aria-label="Dismiss notification"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Active Tab Content */}
      <main className="mx-auto max-w-7xl px-4 py-5 sm:px-6">
        {tab === 'customer' && (
          <CustomerTab
            customer={customer}
            restaurant={restaurant}
            orders={orders}
            activeOrder={activeOrder}
            onSelectOrder={(id) => setActiveOrderId(id)}
            onOrdersUpdated={setOrders}
            onOrderPatched={patchOrder}
            idempotencyKey={idempotencyKey}
            onIdempotencyKeyChange={setIdempotencyKey}
            onResetIdempotencyKey={() => setIdempotencyKey(makeIdempotencyKey())}
            riderLocation={riderLocation}
            liveEta={liveEta}
            sseState={sseState}
            onLog={appendLog}
            onNotify={notify}
            onStartDemo={handleStartDemoActors}
          />
        )}

        {tab === 'restaurant' && (
          <RestaurantTab
            restaurant={restaurant}
            onOrderPatched={patchOrder}
            onLog={appendLog}
            onNotify={notify}
            onStartDemo={handleStartDemoActors}
            onSwitchToRider={() => setTab('rider')}
          />
        )}

        {tab === 'rider' && (
          <RiderTab
            riders={riders}
            selectedRiderId={selectedRiderId}
            onSelectRider={setSelectedRiderId}
            riderPositions={riderPositions}
            autoMove={autoMove}
            onToggleAutoMove={handleToggleAutoMove}
            onSendSinglePing={sendRiderPing}
            onOrderPatched={patchOrder}
            onLog={appendLog}
            onNotify={notify}
            onStartDemo={handleStartDemoActors}
          />
        )}

        {tab === 'log' && (
          <ActivityLogTab
            logs={logs}
            onClear={() => setLogs([])}
            sseState={sseState}
          />
        )}
      </main>

      <AuthModal
        isOpen={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticated={handleAuthenticated}
        onLog={appendLog}
      />
    </div>
  );
}
