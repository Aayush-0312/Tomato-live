import { useCallback, useEffect, useState } from 'react';
import {
  Bike,
  RefreshCw,
  Navigation,
  Clock,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Radio,
  PackageCheck,
} from 'lucide-react';
import { apiRequest, formatInr, shortId } from '../lib/api.js';
import { getStatusBadgeClass } from '../lib/demoData.js';

export default function RiderTab({
  riders,
  selectedRiderId,
  onSelectRider,
  riderPositions,
  autoMove,
  onToggleAutoMove,
  onSendSinglePing,
  onOrderPatched,
  onLog,
  onNotify,
  onStartDemo,
}) {
  const [offers, setOffers] = useState([]);
  const [assignedOrders, setAssignedOrders] = useState([]);
  const [loadingOffers, setLoadingOffers] = useState(false);
  const [pollOffers, setPollOffers] = useState(false);
  const [busyKey, setBusyKey] = useState('');
  const [offerFeedback, setOfferFeedback] = useState(null);
  const [nowMs, setNowMs] = useState(Date.now());

  const activeRider = riders.find((r) => r.id === selectedRiderId) || riders[0] || null;
  const activePos = activeRider ? riderPositions[activeRider.id] : null;

  // Local 1-second timer drives the 30s offer countdown with zero Redis calls
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const fetchOffers = useCallback(async () => {
    if (!activeRider?.token) return;
    setLoadingOffers(true);
    try {
      const { data } = await apiRequest(`/api/riders/${activeRider.id}/offers`, {
        token: activeRider.token,
        onLog,
      });
      const freshOffers = data?.offers || [];

      setOffers((prev) => {
        const freshIds = new Set(freshOffers.map((o) => o.offer_id));
        // Keep recently expired offers visible for 45s so judges can click late to demo 409 OFFER_EXPIRED
        const keptExpired = prev.filter((old) => {
          if (old.rider_id !== activeRider.id) return false;
          if (freshIds.has(old.offer_id)) return false;
          const expiredMs = Date.now() - new Date(old.expires_at).getTime();
          return expiredMs >= -1000 && expiredMs < 45000;
        });
        return [...freshOffers, ...keptExpired];
      });
    } catch (err) {
      onNotify?.('error', `${err.code}: ${err.message}`);
    } finally {
      setLoadingOffers(false);
    }
  }, [activeRider?.id, activeRider?.token, onLog, onNotify]);

  const fetchAssignedOrders = useCallback(async () => {
    if (!activeRider?.token) return;
    try {
      const { data } = await apiRequest('/api/orders', {
        token: activeRider.token,
        onLog,
      });
      setAssignedOrders(data?.orders || []);
    } catch (err) {
      onNotify?.('error', `${err.code}: ${err.message}`);
    }
  }, [activeRider?.token, onLog, onNotify]);

  // Fetch once on tab open or rider switch (avoids constant polling by default)
  useEffect(() => {
    setOfferFeedback(null);
    setOffers([]);
    fetchOffers();
    fetchAssignedOrders();
  }, [fetchOffers, fetchAssignedOrders]);

  // Optional 5s offer polling toggle (OFF by default to save Upstash free-tier quota)
  useEffect(() => {
    if (!pollOffers || !activeRider?.token) return;
    const interval = setInterval(fetchOffers, 5000);
    return () => clearInterval(interval);
  }, [pollOffers, activeRider?.token, fetchOffers]);

  async function handleAcceptOffer(offer) {
    if (!activeRider?.token) return;
    setBusyKey(`accept:${offer.offer_id}`);
    setOfferFeedback(null);
    try {
      const { data } = await apiRequest(
        `/api/riders/${activeRider.id}/offers/${offer.offer_id}/accept`,
        {
          method: 'POST',
          token: activeRider.token,
          onLog,
        }
      );
      setOfferFeedback({
        tone: 'emerald',
        text: `Accepted offer ${shortId(offer.offer_id)}! Order ${shortId(offer.order_id)} assigned to you.`,
      });
      setOffers((prev) => prev.filter((o) => o.offer_id !== offer.offer_id));
      if (data?.order) {
        onOrderPatched?.(data.order);
      }
      fetchAssignedOrders();
    } catch (err) {
      setOfferFeedback({
        tone: 'rose',
        text: `${err.status || ''} ${err.code}: ${err.message}`,
      });
    } finally {
      setBusyKey('');
    }
  }

  async function handleRejectOffer(offer) {
    if (!activeRider?.token) return;
    setBusyKey(`reject:${offer.offer_id}`);
    setOfferFeedback(null);
    try {
      await apiRequest(
        `/api/riders/${activeRider.id}/offers/${offer.offer_id}/reject`,
        {
          method: 'POST',
          token: activeRider.token,
          onLog,
        }
      );
      setOfferFeedback({
        tone: 'amber',
        text: `Rejected offer ${shortId(offer.offer_id)}. Dispatch is reassigning to the next nearest rider.`,
      });
      setOffers((prev) => prev.filter((o) => o.offer_id !== offer.offer_id));
    } catch (err) {
      setOfferFeedback({
        tone: 'rose',
        text: `${err.status || ''} ${err.code}: ${err.message}`,
      });
    } finally {
      setBusyKey('');
    }
  }

  async function handleOrderStatus(order, status) {
    if (!activeRider?.token) return;
    setBusyKey(`order:${order.id}:${status}`);
    try {
      const { data } = await apiRequest(`/api/orders/${order.id}/status`, {
        method: 'POST',
        token: activeRider.token,
        body: { status, reason: `Rider marked ${status}` },
        onLog,
      });
      setAssignedOrders((prev) => prev.map((o) => (o.id === data.id ? data : o)));
      onOrderPatched?.(data);
      onNotify?.('success', `Order ${shortId(data.id)} marked ${data.status}.`);
    } catch (err) {
      onNotify?.('error', `${err.code}: ${err.message}`);
    } finally {
      setBusyKey('');
    }
  }

  if (!activeRider) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center shadow-sm">
        <Bike className="mx-auto mb-3 h-10 w-10 text-slate-300" />
        <h2 className="text-base font-bold text-slate-900">No rider actors loaded</h2>
        <p className="mt-1 text-xs text-slate-500">
          Start Demo Actors to seed 2 riders and test dispatch offers, timeouts &amp; live GPS tracking.
        </p>
        <button
          type="button"
          onClick={onStartDemo}
          className="mt-4 rounded-xl bg-tomato-500 px-4 py-2 text-xs font-semibold text-white hover:bg-tomato-600"
        >
          Start Demo Actors
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Rider Switcher + GPS Auto-Move */}
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-bold text-slate-900">Rider Console</h2>
            <p className="text-xs text-slate-500">
              Switch between seeded riders to test offer timeout, rejection, or race conditions
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onSendSinglePing(activeRider.id)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <Navigation className="h-3.5 w-3.5 text-tomato-500" />
              Send 1 GPS Ping
            </button>

            <button
              type="button"
              onClick={() => onToggleAutoMove(!autoMove, activeRider.id)}
              className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition ${
                autoMove
                  ? 'bg-emerald-600 text-white shadow-sm hover:bg-emerald-700'
                  : 'border border-slate-300 bg-slate-50 text-slate-800 hover:bg-slate-100'
              }`}
            >
              <Radio className={`h-3.5 w-3.5 ${autoMove ? 'animate-pulse' : ''}`} />
              {autoMove ? 'Auto-Move ON (5s)' : 'Go Online / Auto-Move (OFF)'}
            </button>
          </div>
        </div>

        <p className="mt-2.5 text-[11px] text-slate-500">
          Auto-Move is <span className="font-semibold text-slate-700">OFF by default</span> to
          conserve Upstash Redis free-tier commands. When ON, it pings every 5s toward pickup →
          dropoff and automatically stops on <code className="text-slate-700">DELIVERED</code> or
          unmount.
        </p>

        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {riders.map((rider, idx) => {
            const isSelected = rider.id === activeRider.id;
            const pos = riderPositions[rider.id];
            return (
              <button
                key={rider.id}
                type="button"
                onClick={() => onSelectRider(rider.id)}
                className={`flex items-center justify-between rounded-xl border p-3.5 text-left transition ${
                  isSelected
                    ? 'border-tomato-500 bg-tomato-50/60 ring-2 ring-tomato-100'
                    : 'border-slate-200 bg-slate-50/60 hover:border-slate-300 hover:bg-white'
                }`}
              >
                <div className="flex items-center gap-3">
                  <div
                    className={`flex h-9 w-9 items-center justify-center rounded-xl ${
                      isSelected
                        ? 'bg-tomato-500 text-white'
                        : 'bg-white text-slate-500 border border-slate-200'
                    }`}
                  >
                    <Bike className="h-4 w-4" />
                  </div>
                  <div>
                    <div className="text-xs font-bold text-slate-900">
                      {rider.label || `Rider ${idx + 1}`}
                    </div>
                    <div className="font-mono text-[11px] text-slate-500">
                      {shortId(rider.id)}
                    </div>
                  </div>
                </div>
                <div className="text-right text-[10px] text-slate-500">
                  <div>Cap: {rider.capacity ?? 2}</div>
                  {pos && (
                    <div className="font-mono">
                      {pos.lat.toFixed(4)}, {pos.lng.toFixed(4)}
                    </div>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        {activePos && (
          <div className="mt-3 text-[11px] text-slate-500">
            Selected rider coordinates:{' '}
            <span className="font-mono font-medium text-slate-700">
              {activePos.lat.toFixed(5)}, {activePos.lng.toFixed(5)}
            </span>
          </div>
        )}
      </section>

      <div className="grid gap-5 lg:grid-cols-2">
        {/* Active Offers */}
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Dispatch Offers</h3>
              <p className="text-[11px] text-slate-500">
                <code className="text-slate-700">GET /api/riders/:id/offers</code> · 30s live countdown
              </p>
            </div>
            <div className="flex items-center gap-2">
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] font-medium text-slate-600">
                <input
                  type="checkbox"
                  checked={pollOffers}
                  onChange={(e) => setPollOffers(e.target.checked)}
                  className="accent-tomato-500"
                />
                Poll 5s
              </label>
              <button
                type="button"
                onClick={fetchOffers}
                disabled={loadingOffers}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingOffers ? 'animate-spin' : ''}`} />
                Check
              </button>
            </div>
          </div>

          {offerFeedback && (
            <div
              className={`mb-3 flex items-start gap-2 rounded-xl border px-3 py-2.5 text-xs font-medium ${
                offerFeedback.tone === 'emerald'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : offerFeedback.tone === 'amber'
                  ? 'border-amber-200 bg-amber-50 text-amber-900'
                  : 'border-rose-200 bg-rose-50 text-rose-800'
              }`}
            >
              {offerFeedback.tone === 'rose' ? (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              )}
              <span>{offerFeedback.text}</span>
            </div>
          )}

          {offers.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-8 text-center text-xs text-slate-500">
              No active dispatch offers for this rider. Mark an order <span className="font-semibold">READY</span> in the
              Restaurant tab, then click <span className="font-semibold">Check</span>.
            </div>
          ) : (
            <div className="space-y-3">
              {offers.map((offer) => {
                const secondsLeft = Math.max(
                  0,
                  Math.ceil((new Date(offer.expires_at).getTime() - nowMs) / 1000)
                );
                const expired = secondsLeft === 0;
                const progressPct = Math.min(100, (secondsLeft / 30) * 100);

                return (
                  <div
                    key={offer.offer_id}
                    className={`rounded-xl border p-4 ${
                      expired
                        ? 'border-rose-200 bg-rose-50/40'
                        : 'border-indigo-200 bg-indigo-50/30'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="font-mono text-xs font-bold text-slate-900">
                          Offer {shortId(offer.offer_id)}
                        </div>
                        <div className="font-mono text-[11px] text-slate-500">
                          Order {shortId(offer.order_id)}
                        </div>
                      </div>
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-bold ${
                          expired
                            ? 'bg-rose-100 text-rose-700'
                            : secondsLeft <= 8
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-indigo-100 text-indigo-800'
                        }`}
                      >
                        <Clock className="h-3.5 w-3.5" />
                        {expired ? 'EXPIRED (0s)' : `${secondsLeft}s left`}
                      </span>
                    </div>

                    <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-slate-200">
                      <div
                        className={`h-full transition-all duration-1000 ${
                          expired ? 'bg-rose-500' : secondsLeft <= 8 ? 'bg-amber-500' : 'bg-indigo-500'
                        }`}
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>

                    <div className="mt-3 flex flex-wrap gap-3 text-[11px] text-slate-600">
                      {offer.order?.total != null && (
                        <span>
                          Total: <strong className="text-slate-900">{formatInr(offer.order.total)}</strong>
                        </span>
                      )}
                      {offer.distance_km != null && (
                        <span>
                          Distance: <strong>{Number(offer.distance_km).toFixed(2)} km</strong>
                        </span>
                      )}
                      {offer.radius_km != null && (
                        <span>
                          Radius: <strong>{offer.radius_km} km</strong>
                        </span>
                      )}
                    </div>

                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={busyKey === `accept:${offer.offer_id}`}
                        onClick={() => handleAcceptOffer(offer)}
                        className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold text-white transition disabled:opacity-50 ${
                          expired
                            ? 'bg-rose-600 hover:bg-rose-700'
                            : 'bg-emerald-600 hover:bg-emerald-700'
                        }`}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {expired
                          ? 'Accept Offer (Test 409 OFFER_EXPIRED)'
                          : busyKey === `accept:${offer.offer_id}`
                          ? 'Accepting…'
                          : 'Accept Offer'}
                      </button>

                      {!expired && (
                        <button
                          type="button"
                          disabled={busyKey === `reject:${offer.offer_id}`}
                          onClick={() => handleRejectOffer(offer)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >
                          <XCircle className="h-3.5 w-3.5" />
                          Reject
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Assigned Orders */}
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-4 flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Assigned Deliveries</h3>
              <p className="text-[11px] text-slate-500">
                Transition assigned orders through <code className="text-slate-700">PICKED_UP</code> →{' '}
                <code className="text-slate-700">DELIVERED</code>
              </p>
            </div>
            <button
              type="button"
              onClick={fetchAssignedOrders}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>
          </div>

          {assignedOrders.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-8 text-center text-xs text-slate-500">
              No orders assigned to this rider yet.
            </div>
          ) : (
            <div className="space-y-3">
              {assignedOrders.map((order) => (
                <div
                  key={order.id}
                  className="rounded-xl border border-slate-200 bg-slate-50/60 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-xs font-bold text-slate-900">
                      Order {shortId(order.id)}
                    </span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${getStatusBadgeClass(
                        order.status
                      )}`}
                    >
                      {order.status}
                    </span>
                  </div>

                  <div className="mt-2 flex flex-wrap gap-3 text-[11px] text-slate-600">
                    <span>Total: <strong className="text-slate-900">{formatInr(order.total)}</strong></span>
                    <span>ETA: <strong>{order.eta_minutes ?? '—'} min</strong></span>
                  </div>

                  <div className="mt-3 flex flex-wrap gap-2">
                    {order.status === 'READY' && (
                      <button
                        type="button"
                        disabled={busyKey === `order:${order.id}:PICKED_UP`}
                        onClick={() => handleOrderStatus(order, 'PICKED_UP')}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                      >
                        <PackageCheck className="h-3.5 w-3.5" />
                        Mark Picked Up
                      </button>
                    )}

                    {order.status === 'PICKED_UP' && (
                      <button
                        type="button"
                        disabled={busyKey === `order:${order.id}:DELIVERED`}
                        onClick={() => handleOrderStatus(order, 'DELIVERED')}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Mark Delivered
                      </button>
                    )}

                    {order.status === 'DELIVERED' && (
                      <span className="text-[11px] font-semibold text-emerald-700">
                        Completed — rider capacity released
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
