import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, ChefHat, XCircle, ArrowRight, CheckCircle2 } from 'lucide-react';
import { apiRequest, formatInr, shortId } from '../lib/api.js';
import { getStatusBadgeClass } from '../lib/demoData.js';

export default function RestaurantTab({
  restaurant,
  onOrderPatched,
  onLog,
  onNotify,
  onStartDemo,
  onSwitchToRider,
}) {
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState('');

  const fetchOrders = useCallback(async () => {
    if (!restaurant?.token) return;
    setLoading(true);
    try {
      const { data } = await apiRequest('/api/orders', {
        token: restaurant.token,
        onLog,
      });
      setOrders(data?.orders || []);
    } catch (err) {
      onNotify?.('error', `${err.code}: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }, [restaurant?.token, onLog, onNotify]);

  useEffect(() => {
    fetchOrders();
  }, [fetchOrders]);

  async function updateOrderStatus(orderId, status) {
    if (!restaurant?.token) return;
    setBusyId(`${orderId}:${status}`);
    try {
      const { data } = await apiRequest(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: restaurant.token,
        body: { status, reason: `Restaurant set status to ${status}` },
        onLog,
      });
      setOrders((prev) => prev.map((o) => (o.id === data.id ? data : o)));
      onOrderPatched?.(data);
      if (status === 'READY') {
        onNotify?.(
          'success',
          `Order ${shortId(data.id)} marked READY — async BullMQ dispatch started! Check the Rider tab.`
        );
      } else {
        onNotify?.('info', `Order ${shortId(data.id)} updated to ${data.status}.`);
      }
    } catch (err) {
      onNotify?.('error', `${err.code}: ${err.message}`);
    } finally {
      setBusyId('');
    }
  }

  if (!restaurant?.token) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center shadow-sm">
        <ChefHat className="mx-auto mb-3 h-10 w-10 text-slate-300" />
        <h2 className="text-base font-bold text-slate-900">No restaurant actor loaded</h2>
        <p className="mt-1 text-xs text-slate-500">
          Start Demo Actors or sign in with a restaurant account to view incoming orders.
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
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div>
          <h2 className="text-base font-bold text-slate-900">Restaurant Kitchen Queue</h2>
          <p className="text-xs text-slate-500">
            Role-scoped <code className="text-slate-700">GET /api/orders</code> · Mark{' '}
            <code className="text-slate-700">ACCEPTED</code> orders{' '}
            <code className="text-slate-700">READY</code> to enqueue BullMQ rider dispatch
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span className="rounded-lg bg-slate-100 px-2.5 py-1 font-mono text-[11px] text-slate-600">
            Restaurant: {shortId(restaurant.id)}
          </span>
          <button
            type="button"
            onClick={fetchOrders}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh Orders
          </button>
        </div>
      </div>

      {orders.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500">
          No orders yet for this restaurant. Place an order from the Customer tab first.
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {orders.map((order) => {
            const itemsText = Array.isArray(order.items)
              ? order.items.map((i) => `${i.qty}× ${i.name}`).join(', ')
              : '—';
            const canReady = order.status === 'ACCEPTED';
            const canCancel = ['PLACED', 'ACCEPTED'].includes(order.status);

            return (
              <div
                key={order.id}
                className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
              >
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-xs font-bold text-slate-800">
                      #{shortId(order.id)}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${getStatusBadgeClass(
                          order.status
                        )}`}
                      >
                        {order.status}
                      </span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getStatusBadgeClass(
                          order.dispatch_status
                        )}`}
                      >
                        {order.dispatch_status}
                      </span>
                    </div>
                  </div>

                  <p className="mt-2.5 text-xs text-slate-700">{itemsText}</p>

                  <div className="mt-3 grid grid-cols-3 gap-2 rounded-xl bg-slate-50 p-2.5 text-[11px]">
                    <div>
                      <span className="block text-[10px] uppercase text-slate-400">Total</span>
                      <span className="font-bold text-slate-900">{formatInr(order.total)}</span>
                    </div>
                    <div>
                      <span className="block text-[10px] uppercase text-slate-400">Payment</span>
                      <span className="font-semibold text-slate-700">{order.payment_status}</span>
                    </div>
                    <div>
                      <span className="block text-[10px] uppercase text-slate-400">Rider</span>
                      <span className="font-mono font-semibold text-slate-700">
                        {order.rider_id ? shortId(order.rider_id) : '—'}
                      </span>
                    </div>
                  </div>

                  <div className="mt-2 text-[11px] text-slate-400">
                    Placed {new Date(order.created_at).toLocaleTimeString()}
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                  {canReady && (
                    <button
                      type="button"
                      disabled={busyId === `${order.id}:READY`}
                      onClick={() => updateOrderStatus(order.id, 'READY')}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-tomato-500 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-tomato-600 disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {busyId === `${order.id}:READY` ? 'Dispatching…' : 'Mark Ready'}
                    </button>
                  )}

                  {order.status === 'PLACED' && (
                    <span className="text-[11px] font-medium text-amber-700">
                      Awaiting payment webhook / Razorpay verify
                    </span>
                  )}

                  {order.status === 'READY' && !order.rider_id && (
                    <button
                      type="button"
                      onClick={onSwitchToRider}
                      className="inline-flex items-center gap-1 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                    >
                      View Offers in Rider Tab
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  )}

                  {canCancel && (
                    <button
                      type="button"
                      disabled={busyId === `${order.id}:CANCELLED`}
                      onClick={() => updateOrderStatus(order.id, 'CANCELLED')}
                      className="ml-auto inline-flex items-center gap-1 rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
