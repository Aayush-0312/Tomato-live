import { useEffect, useState } from 'react';
import {
  ShoppingBag,
  Plus,
  Minus,
  KeyRound,
  RefreshCw,
  CreditCard,
  MapPin,
  Clock,
  Radio,
  Sparkles,
  Send,
  XCircle,
  CheckCircle2,
  AlertTriangle,
  Bike,
  UtensilsCrossed,
} from 'lucide-react';
import LiveMap from './LiveMap.jsx';
import { apiRequest, formatInr, shortId } from '../lib/api.js';
import {
  SAMPLE_MENU,
  ORDER_STEPS,
  DEMO_DROPOFF,
  getStatusBadgeClass,
} from '../lib/demoData.js';
import { loadRazorpayScript } from '../lib/razorpay.js';

const QUICK_QUESTIONS = [
  'Where is my order right now?',
  'Why is my order delayed?',
  'Has a rider been assigned yet?',
];

export default function CustomerTab({
  customer,
  restaurant,
  orders,
  activeOrder,
  onSelectOrder,
  onOrdersUpdated,
  onOrderPatched,
  idempotencyKey,
  onIdempotencyKeyChange,
  onResetIdempotencyKey,
  riderLocation,
  liveEta,
  sseState,
  onLog,
  onNotify,
  onStartDemo,
}) {
  const [cart, setCart] = useState({ biryani: 1, lassi: 0, 'mango-lassi': 1 });
  const [dropoffLat, setDropoffLat] = useState(String(DEMO_DROPOFF.lat));
  const [dropoffLng, setDropoffLng] = useState(String(DEMO_DROPOFF.lng));
  const [address, setAddress] = useState(DEMO_DROPOFF.address);
  const [placing, setPlacing] = useState(false);
  const [paying, setPaying] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [orderNotice, setOrderNotice] = useState(null);
  const [paymentNotice, setPaymentNotice] = useState(null);

  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [chatMessages, setChatMessages] = useState([]);

  // Clean up unused placeholder key if present on mount
  useEffect(() => {
    setCart((prev) => {
      if ('lassi' in prev) {
        const next = { ...prev };
        delete next.lassi;
        return next;
      }
      return prev;
    });
  }, []);

  const cartItems = SAMPLE_MENU.filter((m) => (cart[m.id] || 0) > 0).map((m) => ({
    name: m.name,
    qty: cart[m.id],
    price: m.price,
  }));

  const cartTotal = cartItems.reduce((sum, item) => sum + item.qty * item.price, 0);

  function updateQty(itemId, delta) {
    setCart((prev) => {
      const nextQty = Math.max(0, (prev[itemId] || 0) + delta);
      return { ...prev, [itemId]: nextQty };
    });
  }

  async function refreshOrders() {
    if (!customer?.token) return;
    setRefreshing(true);
    try {
      const { data } = await apiRequest('/api/orders', {
        token: customer.token,
        onLog,
      });
      onOrdersUpdated(data?.orders || []);
    } catch (err) {
      onNotify?.('error', `${err.code}: ${err.message}`);
    } finally {
      setRefreshing(false);
    }
  }

  async function handlePlaceOrder(useReplay = false) {
    if (!customer?.token) {
      onNotify?.('error', 'Click "Start Demo Actors" or sign in as a customer first.');
      return;
    }
    if (cartItems.length === 0) {
      onNotify?.('error', 'Add at least one menu item to your cart.');
      return;
    }

    const lat = Number(dropoffLat);
    const lng = Number(dropoffLng);
    if (Number.isNaN(lat) || Number.isNaN(lng)) {
      onNotify?.('error', 'Dropoff latitude and longitude must be valid numbers.');
      return;
    }

    setPlacing(true);
    setOrderNotice(null);
    setPaymentNotice(null);

    try {
      const body = {
        ...(restaurant?.id ? { restaurant_id: restaurant.id } : { pickup: { lat: 12.9716, lng: 77.5946 } }),
        dropoff: { lat, lng },
        delivery_address: address.trim() || DEMO_DROPOFF.address,
        items: cartItems,
        currency: 'INR',
      };

      const { status, data } = await apiRequest('/api/orders', {
        method: 'POST',
        token: customer.token,
        headers: { 'Idempotency-Key': idempotencyKey.trim() },
        body,
        onLog,
      });

      onOrderPatched(data);
      onSelectOrder(data.id);

      const isReplay = status === 200;
      setOrderNotice({
        tone: isReplay ? 'amber' : 'emerald',
        text: isReplay
          ? `Idempotent replay (200 OK): returned existing order ${shortId(data.id)} without creating a duplicate.`
          : useReplay
          ? `Created order ${shortId(data.id)} (201 Created). Click "Replay Same Key" to verify idempotency!`
          : `Order ${shortId(data.id)} placed (201 Created) · Total ${formatInr(data.total)}.`,
      });
    } catch (err) {
      setOrderNotice({ tone: 'rose', text: `${err.code}: ${err.message}` });
    } finally {
      setPlacing(false);
    }
  }

  async function handlePayWithRazorpay() {
    if (!customer?.token || !activeOrder) return;

    setPaying(true);
    setPaymentNotice(null);

    try {
      const { data: rzpInit } = await apiRequest('/api/payments/razorpay/order', {
        method: 'POST',
        token: customer.token,
        body: { order_id: activeOrder.id },
        onLog,
      });

      const loaded = await loadRazorpayScript();
      if (!loaded || !window.Razorpay) {
        setPaymentNotice({
          tone: 'rose',
          text: 'Could not load Razorpay Checkout script (checkout.razorpay.com). Check your network or ad blocker.',
        });
        setPaying(false);
        return;
      }

      const options = {
        key: rzpInit.key_id,
        amount: rzpInit.amount,
        currency: rzpInit.currency,
        name: 'Tomato Live',
        description: `Order ${shortId(activeOrder.id)}`,
        order_id: rzpInit.razorpay_order_id,
        theme: { color: '#e23744' },
        handler: async function onCheckoutSuccess(response) {
          try {
            const { data: verifyData } = await apiRequest('/api/payments/razorpay/verify', {
              method: 'POST',
              token: customer.token,
              body: {
                order_id: activeOrder.id,
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
              },
              onLog,
            });
            if (verifyData?.order) {
              onOrderPatched(verifyData.order);
            }
            setPaymentNotice({
              tone: 'emerald',
              text: verifyData?.duplicate
                ? `Payment already verified (duplicate: true). Order is ${verifyData.order?.status || 'ACCEPTED'}.`
                : `Razorpay payment verified! Order moved PLACED → ACCEPTED (${response.razorpay_payment_id}).`,
            });
          } catch (verifyErr) {
            setPaymentNotice({
              tone: 'rose',
              text: `Verification failed (${verifyErr.code}): ${verifyErr.message}`,
            });
          } finally {
            setPaying(false);
          }
        },
        modal: {
          ondismiss: () => {
            setPaying(false);
            setPaymentNotice({
              tone: 'amber',
              text: 'Razorpay checkout popup was closed before completing payment.',
            });
          },
        },
      };

      const instance = new window.Razorpay(options);
      instance.on('payment.failed', (failure) => {
        setPaying(false);
        setPaymentNotice({
          tone: 'rose',
          text: `Payment failed: ${failure?.error?.description || 'Try again with a Razorpay test card/UPI.'}`,
        });
      });
      instance.open();
    } catch (err) {
      setPaying(false);
      if (err.code === 'RAZORPAY_NOT_CONFIGURED' || err.status === 503) {
        setPaymentNotice({
          tone: 'amber',
          text: 'Razorpay Test Mode keys are not configured on the backend yet (503 RAZORPAY_NOT_CONFIGURED). Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Render to open live Test Mode checkout, or pay via the signed /api/payments/webhook.',
        });
      } else {
        setPaymentNotice({ tone: 'rose', text: `${err.code}: ${err.message}` });
      }
    }
  }

  async function handleCancelOrder() {
    if (!customer?.token || !activeOrder) return;
    setCancelling(true);
    try {
      const { data } = await apiRequest(`/api/orders/${activeOrder.id}/status`, {
        method: 'POST',
        token: customer.token,
        body: { status: 'CANCELLED', reason: 'Cancelled from Customer demo tab' },
        onLog,
      });
      onOrderPatched(data);
      onNotify?.('info', `Order ${shortId(data.id)} cancelled.`);
    } catch (err) {
      onNotify?.('error', `${err.code}: ${err.message}`);
    } finally {
      setCancelling(false);
    }
  }

  async function handleAskSupport(customText) {
    const prompt = (customText ?? question).trim();
    if (!prompt || !customer?.token) return;

    setAsking(true);
    setChatMessages((prev) => [
      ...prev,
      { id: `u-${Date.now()}`, role: 'user', text: prompt },
    ]);
    if (!customText) setQuestion('');

    try {
      const { data } = await apiRequest('/api/support/ask', {
        method: 'POST',
        token: customer.token,
        body: {
          ...(activeOrder?.id ? { order_id: activeOrder.id } : {}),
          question: prompt,
        },
        onLog,
      });
      setChatMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          text: data.answer,
          delay_reason: data.delay_reason,
          recommended_action: data.recommended_action,
          ai_fallback: data.ai_fallback,
          source: data.source,
        },
      ]);
    } catch (err) {
      setChatMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: 'error',
          text: `${err.code}: ${err.message}`,
        },
      ]);
    } finally {
      setAsking(false);
    }
  }

  const currentStepIndex = activeOrder ? ORDER_STEPS.indexOf(activeOrder.status) : -1;
  const displayEta = liveEta ?? activeOrder?.eta_minutes ?? null;

  if (!customer?.token) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center shadow-sm">
        <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-tomato-50 text-tomato-500">
          <UtensilsCrossed className="h-6 w-6" />
        </div>
        <h2 className="text-lg font-bold text-slate-900">Ready to demo Tomato Live?</h2>
        <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">
          Click <span className="font-semibold text-slate-800">Start Demo Actors</span> to instantly seed
          1 customer, 1 restaurant, and 2 nearby Bengaluru riders in PostgreSQL &amp; Redis.
        </p>
        <button
          type="button"
          onClick={onStartDemo}
          className="mt-5 inline-flex items-center gap-2 rounded-xl bg-tomato-500 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-tomato-600"
        >
          Start Demo Actors
        </button>
      </div>
    );
  }

  return (
    <div className="grid gap-5 xl:grid-cols-12">
      {/* LEFT COLUMN: Menu + Cart + Idempotency */}
      <div className="space-y-5 xl:col-span-5">
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-base font-bold text-slate-900">Menu</h2>
              <p className="text-xs text-slate-500">
                Prices in INR · Server recalculates order total on checkout
              </p>
            </div>
            <span className="rounded-full bg-tomato-50 px-2.5 py-1 text-[11px] font-semibold text-tomato-600">
              {restaurant ? `Kitchen ${shortId(restaurant.id)}` : 'Bengaluru Kitchen'}
            </span>
          </div>

          <div className="space-y-2.5">
            {SAMPLE_MENU.map((item) => {
              const qty = cart[item.id] || 0;
              return (
                <div
                  key={item.id}
                  className="flex items-start justify-between gap-3 rounded-xl border border-slate-100 bg-slate-50/60 p-3 transition hover:border-slate-200 hover:bg-white"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className={`inline-block h-2.5 w-2.5 rounded-sm border ${
                          item.veg
                            ? 'border-emerald-600 bg-emerald-500'
                            : 'border-rose-600 bg-rose-500'
                        }`}
                        title={item.veg ? 'Vegetarian' : 'Non-vegetarian'}
                      />
                      <span className="truncate text-sm font-semibold text-slate-900">
                        {item.name}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500">{item.description}</p>
                    <div className="mt-1.5 flex items-center gap-2">
                      <span className="text-sm font-bold text-slate-900">
                        {formatInr(item.price)}
                      </span>
                      <span className="rounded bg-slate-200/70 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                        {item.tag}
                      </span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white p-1">
                    <button
                      type="button"
                      onClick={() => updateQty(item.id, -1)}
                      disabled={qty === 0}
                      className="rounded p-1 text-slate-600 hover:bg-slate-100 disabled:opacity-30"
                      aria-label={`Remove one ${item.name}`}
                    >
                      <Minus className="h-3.5 w-3.5" />
                    </button>
                    <span className="w-5 text-center text-xs font-bold text-slate-900">
                      {qty}
                    </span>
                    <button
                      type="button"
                      onClick={() => updateQty(item.id, 1)}
                      className="rounded p-1 text-tomato-600 hover:bg-tomato-50"
                      aria-label={`Add one ${item.name}`}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-3 flex items-center gap-2">
            <ShoppingBag className="h-4 w-4 text-tomato-500" />
            <h2 className="text-base font-bold text-slate-900">Cart &amp; Idempotent Checkout</h2>
          </div>

          {cartItems.length === 0 ? (
            <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">
              Your cart is empty. Add items from the menu above.
            </p>
          ) : (
            <ul className="mb-3 space-y-1.5 text-xs">
              {cartItems.map((item) => (
                <li key={item.name} className="flex justify-between text-slate-700">
                  <span>
                    {item.qty}× {item.name}
                  </span>
                  <span className="font-semibold text-slate-900">
                    {formatInr(item.qty * item.price)}
                  </span>
                </li>
              ))}
              <li className="flex justify-between border-t border-slate-100 pt-2 text-sm font-bold text-slate-900">
                <span>Estimated Total</span>
                <span>{formatInr(cartTotal)}</span>
              </li>
            </ul>
          )}

          <div className="space-y-3 border-t border-slate-100 pt-3">
            <div>
              <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Delivery Address
              </label>
              <input
                type="text"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-1.5 text-xs focus:border-tomato-500 focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[11px] font-semibold text-slate-500">
                  Dropoff Lat
                </label>
                <input
                  type="text"
                  value={dropoffLat}
                  onChange={(e) => setDropoffLat(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 font-mono text-xs focus:border-tomato-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-semibold text-slate-500">
                  Dropoff Lng
                </label>
                <input
                  type="text"
                  value={dropoffLng}
                  onChange={(e) => setDropoffLng(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 font-mono text-xs focus:border-tomato-500 focus:outline-none"
                />
              </div>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <KeyRound className="h-3 w-3" />
                  Idempotency-Key
                </label>
                <button
                  type="button"
                  onClick={onResetIdempotencyKey}
                  className="text-[11px] font-semibold text-tomato-600 hover:underline"
                >
                  New Key
                </button>
              </div>
              <input
                type="text"
                value={idempotencyKey}
                onChange={(e) => onIdempotencyKeyChange(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-700 focus:border-tomato-500 focus:bg-white focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                disabled={placing || cartItems.length === 0}
                onClick={() => handlePlaceOrder(false)}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-tomato-500 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-tomato-600 disabled:opacity-50"
              >
                {placing ? 'Placing…' : `Place Order (${formatInr(cartTotal)})`}
              </button>
              <button
                type="button"
                disabled={placing || cartItems.length === 0}
                onClick={() => handlePlaceOrder(true)}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
                title="Sends POST /api/orders again with the exact same Idempotency-Key"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Replay Same Key
              </button>
            </div>

            {orderNotice && (
              <div
                className={`rounded-lg border px-3 py-2 text-xs font-medium ${
                  orderNotice.tone === 'emerald'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : orderNotice.tone === 'amber'
                    ? 'border-amber-200 bg-amber-50 text-amber-800'
                    : 'border-rose-200 bg-rose-50 text-rose-800'
                }`}
              >
                {orderNotice.text}
              </div>
            )}
          </div>
        </section>
      </div>

      {/* RIGHT COLUMN: Order Stepper + Razorpay + Live Map + AI Support */}
      <div className="space-y-5 xl:col-span-7">
        {/* Order Tracking Card */}
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-bold text-slate-900">Active Order &amp; Live Tracking</h2>
              <p className="text-xs text-slate-500">
                SSE stream updates status, rider assignment, coordinates &amp; ETA in real time
              </p>
            </div>

            <div className="flex items-center gap-2">
              {orders.length > 0 && (
                <select
                  value={activeOrder?.id || ''}
                  onChange={(e) => onSelectOrder(e.target.value)}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-700 focus:border-tomato-500 focus:outline-none"
                >
                  {orders.map((o) => (
                    <option key={o.id} value={o.id}>
                      {shortId(o.id)} · {o.status} · {formatInr(o.total)}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                onClick={refreshOrders}
                disabled={refreshing}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>
          </div>

          {!activeOrder ? (
            <div className="mb-4 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-4 text-xs text-slate-500">
              Place an order from the left panel to activate Razorpay checkout, live SSE tracking,
              and AI support. Map below previews central Bengaluru coordinates.
            </div>
          ) : (
            <>
              <div className="mb-4 flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs font-semibold text-slate-700">
                  {activeOrder.id}
                </span>
                <span
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${getStatusBadgeClass(
                    activeOrder.status
                  )}`}
                >
                  {activeOrder.status}
                </span>
                <span
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${getStatusBadgeClass(
                    activeOrder.dispatch_status
                  )}`}
                >
                  Dispatch: {activeOrder.dispatch_status}
                </span>
                <span
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${getStatusBadgeClass(
                    activeOrder.payment_status
                  )}`}
                >
                  Payment: {activeOrder.payment_status}
                </span>
                {activeOrder.delay_reason && (
                  <span className="rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[11px] font-semibold text-rose-700">
                    Delay: {activeOrder.delay_reason}
                  </span>
                )}
              </div>

              {/* Status Stepper */}
              <div className="mb-5 grid grid-cols-5 gap-1.5">
                {ORDER_STEPS.map((step, idx) => {
                  const isCancelled = activeOrder.status === 'CANCELLED';
                  const completed = !isCancelled && currentStepIndex >= idx;
                  const current = !isCancelled && currentStepIndex === idx;
                  return (
                    <div key={step} className="text-center">
                      <div
                        className={`mx-auto mb-1.5 flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold transition ${
                          completed
                            ? current
                              ? 'bg-tomato-500 text-white ring-4 ring-tomato-100'
                              : 'bg-emerald-500 text-white'
                            : 'bg-slate-100 text-slate-400'
                        }`}
                      >
                        {completed && !current ? (
                          <CheckCircle2 className="h-4 w-4" />
                        ) : (
                          idx + 1
                        )}
                      </div>
                      <div
                        className={`text-[10px] font-semibold leading-tight ${
                          current
                            ? 'text-tomato-600'
                            : completed
                            ? 'text-slate-800'
                            : 'text-slate-400'
                        }`}
                      >
                        {step.replace('_', ' ')}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Metrics Row */}
              <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-xl border border-slate-100 bg-slate-50 p-3">
                  <div className="text-[10px] font-semibold uppercase text-slate-500">Total</div>
                  <div className="mt-0.5 text-sm font-bold text-slate-900">
                    {formatInr(activeOrder.total)}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-100 bg-slate-50 p-3">
                  <div className="flex items-center gap-1 text-[10px] font-semibold uppercase text-slate-500">
                    <Clock className="h-3 w-3" /> Live ETA
                  </div>
                  <div className="mt-0.5 text-sm font-bold text-tomato-600">
                    {displayEta != null ? `${displayEta} min` : 'Pending'}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-100 bg-slate-50 p-3">
                  <div className="flex items-center gap-1 text-[10px] font-semibold uppercase text-slate-500">
                    <Bike className="h-3 w-3" /> Rider
                  </div>
                  <div className="mt-0.5 truncate font-mono text-xs font-semibold text-slate-800">
                    {activeOrder.rider_id ? shortId(activeOrder.rider_id) : 'Unassigned'}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-100 bg-slate-50 p-3">
                  <div className="flex items-center gap-1 text-[10px] font-semibold uppercase text-slate-500">
                    <Radio className="h-3 w-3" /> SSE Feed
                  </div>
                  <div className="mt-0.5 text-xs font-bold capitalize text-slate-800">
                    {sseState}
                  </div>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="mb-4 flex flex-wrap items-center gap-2">
                {activeOrder.status === 'PLACED' && (
                  <button
                    type="button"
                    disabled={paying}
                    onClick={handlePayWithRazorpay}
                    className="inline-flex items-center gap-2 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-slate-800 disabled:opacity-60"
                  >
                    <CreditCard className="h-4 w-4 text-tomato-400" />
                    {paying
                      ? 'Opening Razorpay…'
                      : `Pay ${formatInr(activeOrder.total)} with Razorpay`}
                  </button>
                )}

                {['PLACED', 'ACCEPTED'].includes(activeOrder.status) && (
                  <button
                    type="button"
                    disabled={cancelling}
                    onClick={handleCancelOrder}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs font-semibold text-rose-700 transition hover:bg-rose-100 disabled:opacity-50"
                  >
                    <XCircle className="h-4 w-4" />
                    {cancelling ? 'Cancelling…' : 'Cancel Order'}
                  </button>
                )}
              </div>

              {paymentNotice && (
                <div
                  className={`mb-4 flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-xs font-medium ${
                    paymentNotice.tone === 'emerald'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                      : paymentNotice.tone === 'amber'
                      ? 'border-amber-200 bg-amber-50 text-amber-900'
                      : 'border-rose-200 bg-rose-50 text-rose-800'
                  }`}
                >
                  {paymentNotice.tone === 'amber' ? (
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  ) : paymentNotice.tone === 'emerald' ? (
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                  ) : (
                    <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  )}
                  <span>{paymentNotice.text}</span>
                </div>
              )}
            </>
          )}

          {/* Live Map */}
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
            <span className="inline-flex items-center gap-1 font-medium text-slate-600">
              <MapPin className="h-3.5 w-3.5 text-tomato-500" />
              🍳 Pickup · 🏠 Dropoff · 🛵 Rider (live SSE)
            </span>
            {riderLocation && (
              <span className="font-mono text-[11px] text-slate-500">
                Rider: {riderLocation.lat.toFixed(4)}, {riderLocation.lng.toFixed(4)}
              </span>
            )}
          </div>
          <LiveMap order={activeOrder} riderLocation={riderLocation} heightClass="h-72" />
        </section>

        {/* AI Support Panel */}
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-tomato-50 text-tomato-500">
                <Sparkles className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-sm font-bold text-slate-900">AI Order Support</h2>
                <p className="text-[11px] text-slate-500">
                  Gemini 3.5 Flash-Lite tool-calling with deterministic Postgres/Redis fallback
                </p>
              </div>
            </div>
            {activeOrder && (
              <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-medium text-slate-600">
                Context: {shortId(activeOrder.id)}
              </span>
            )}
          </div>

          <div className="mb-3 flex flex-wrap gap-1.5">
            {QUICK_QUESTIONS.map((q) => (
              <button
                key={q}
                type="button"
                disabled={asking}
                onClick={() => handleAskSupport(q)}
                className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-[11px] font-medium text-slate-700 transition hover:border-tomato-200 hover:bg-tomato-50 hover:text-tomato-700"
              >
                {q}
              </button>
            ))}
          </div>

          <div className="mb-3 max-h-60 space-y-2.5 overflow-y-auto rounded-xl border border-slate-100 bg-slate-50/70 p-3">
            {chatMessages.length === 0 ? (
              <p className="py-4 text-center text-xs text-slate-400">
                Ask a question about your order status, delays, or ETA.
              </p>
            ) : (
              chatMessages.map((msg) => (
                <div
                  key={msg.id}
                  className={`rounded-xl px-3.5 py-2.5 text-xs ${
                    msg.role === 'user'
                      ? 'ml-8 bg-slate-900 text-white'
                      : msg.role === 'error'
                      ? 'mr-4 border border-rose-200 bg-rose-50 text-rose-700'
                      : 'mr-4 border border-slate-200 bg-white text-slate-800 shadow-xs'
                  }`}
                >
                  {msg.role === 'assistant' && (
                    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                      <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-700">
                        {msg.delay_reason}
                      </span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                          msg.ai_fallback
                            ? 'border-amber-200 bg-amber-50 text-amber-800'
                            : 'border-emerald-200 bg-emerald-50 text-emerald-700'
                        }`}
                      >
                        {msg.ai_fallback ? 'DB Fallback' : `AI: ${msg.source}`}
                      </span>
                    </div>
                  )}
                  <p className="leading-relaxed">{msg.text}</p>
                  {msg.recommended_action && (
                    <p className="mt-1.5 border-t border-slate-100 pt-1.5 text-[11px] text-slate-500">
                      <span className="font-semibold text-slate-700">Next step:</span>{' '}
                      {msg.recommended_action}
                    </p>
                  )}
                </div>
              ))
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleAskSupport();
            }}
            className="flex gap-2"
          >
            <input
              type="text"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask why your order is taking longer…"
              className="flex-1 rounded-xl border border-slate-200 px-3.5 py-2 text-xs focus:border-tomato-500 focus:outline-none focus:ring-2 focus:ring-tomato-100"
            />
            <button
              type="submit"
              disabled={asking || !question.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-tomato-500 px-4 py-2 text-xs font-semibold text-white transition hover:bg-tomato-600 disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              {asking ? 'Asking…' : 'Ask'}
            </button>
          </form>
        </section>
      </div>
    </div>
  );
}
