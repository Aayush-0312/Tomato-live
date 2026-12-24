import { useEffect, useMemo } from 'react';
import L from 'leaflet';
import {
  MapContainer,
  TileLayer,
  Marker,
  Popup,
  Polyline,
  useMap,
} from 'react-leaflet';
import { DEMO_CENTER, DEMO_DROPOFF } from '../lib/demoData.js';

// Custom divIcon markers avoid broken PNG asset paths in Vite production builds
const restaurantIcon = L.divIcon({
  className: '',
  iconSize: [32, 32],
  iconAnchor: [16, 16],
  html: `<div style="width:32px;height:32px;border-radius:9999px;background:#4f46e5;color:#fff;border:3px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,0.28);display:flex;align-items:center;justify-content:center;font-size:14px;">🍳</div>`,
});

const dropoffIcon = L.divIcon({
  className: '',
  iconSize: [32, 32],
  iconAnchor: [16, 16],
  html: `<div style="width:32px;height:32px;border-radius:9999px;background:#059669;color:#fff;border:3px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,0.28);display:flex;align-items:center;justify-content:center;font-size:14px;">🏠</div>`,
});

const riderIcon = L.divIcon({
  className: '',
  iconSize: [38, 38],
  iconAnchor: [19, 19],
  html: `<div class="rider-pulse-pin" style="width:38px;height:38px;"><span class="rider-pulse-ring"></span><div style="position:relative;width:30px;height:30px;border-radius:9999px;background:#e23744;color:#fff;border:3px solid #fff;box-shadow:0 4px 12px rgba(226,55,68,0.45);display:flex;align-items:center;justify-content:center;font-size:14px;">🛵</div></div>`,
});

function FitBoundsHelper({ points, fitKey }) {
  const map = useMap();

  useEffect(() => {
    if (!points || points.length === 0) return;
    if (points.length === 1) {
      map.setView(points[0], 15);
      return;
    }
    const bounds = L.latLngBounds(points);
    map.fitBounds(bounds, { padding: [38, 38], maxZoom: 15 });
    // Refit only when the selected order changes, not on every 5s rider GPS tick
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, fitKey]);

  return null;
}

export default function LiveMap({ order, riderLocation, heightClass = 'h-72' }) {
  const pickup = order
    ? { lat: Number(order.pickup_lat), lng: Number(order.pickup_lng) }
    : DEMO_CENTER;
  const dropoff = order
    ? { lat: Number(order.delivery_lat), lng: Number(order.delivery_lng) }
    : DEMO_DROPOFF;

  const validRider =
    riderLocation &&
    typeof riderLocation.lat === 'number' &&
    typeof riderLocation.lng === 'number';

  const points = useMemo(() => {
    const arr = [
      [pickup.lat, pickup.lng],
      [dropoff.lat, dropoff.lng],
    ];
    if (validRider) {
      arr.push([riderLocation.lat, riderLocation.lng]);
    }
    return arr;
  }, [pickup.lat, pickup.lng, dropoff.lat, dropoff.lng, validRider, riderLocation]);

  const routeLine = [
    [pickup.lat, pickup.lng],
    [dropoff.lat, dropoff.lng],
  ];

  const fitKey = order?.id || 'default-preview';

  return (
    <div className={`overflow-hidden rounded-xl border border-slate-200 bg-slate-100 ${heightClass}`}>
      <MapContainer
        center={[pickup.lat, pickup.lng]}
        zoom={14}
        scrollWheelZoom
        className="h-full w-full"
      >
        <TileLayer
          url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
          attribution="&copy; OpenStreetMap contributors"
        />

        <FitBoundsHelper points={points} fitKey={fitKey} />

        <Polyline
          positions={routeLine}
          pathOptions={{ color: '#e23744', weight: 3, dashArray: '7 7', opacity: 0.7 }}
        />

        <Marker position={[pickup.lat, pickup.lng]} icon={restaurantIcon}>
          <Popup>
            <div className="text-xs">
              <div className="font-bold text-slate-900">Restaurant (Pickup)</div>
              <div className="font-mono text-[11px] text-slate-600">
                {pickup.lat.toFixed(4)}, {pickup.lng.toFixed(4)}
              </div>
            </div>
          </Popup>
        </Marker>

        <Marker position={[dropoff.lat, dropoff.lng]} icon={dropoffIcon}>
          <Popup>
            <div className="text-xs">
              <div className="font-bold text-slate-900">Dropoff Location</div>
              <div className="font-mono text-[11px] text-slate-600">
                {dropoff.lat.toFixed(4)}, {dropoff.lng.toFixed(4)}
              </div>
            </div>
          </Popup>
        </Marker>

        {validRider && (
          <Marker position={[riderLocation.lat, riderLocation.lng]} icon={riderIcon}>
            <Popup>
              <div className="text-xs">
                <div className="font-bold text-tomato-600">Live Rider Location</div>
                <div className="font-mono text-[11px] text-slate-600">
                  {riderLocation.lat.toFixed(5)}, {riderLocation.lng.toFixed(5)}
                </div>
                {riderLocation.updated_at && (
                  <div className="mt-1 text-[10px] text-slate-500">
                    Updated {new Date(riderLocation.updated_at).toLocaleTimeString()}
                  </div>
                )}
              </div>
            </Popup>
          </Marker>
        )}
      </MapContainer>
    </div>
  );
}
