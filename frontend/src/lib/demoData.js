// Coordinates match scripts/simulate.js (central Bengaluru)
export const DEMO_CENTER = {
  lat: 12.9716,
  lng: 77.5946,
};

export const DEMO_DROPOFF = {
  lat: 12.9816,
  lng: 77.6046,
  address: '100 Feet Road, Indiranagar, Bengaluru',
};

export const SAMPLE_MENU = [
  {
    id: 'biryani',
    name: 'Hyderabadi Dum Biryani',
    description: 'Saffron basmati rice, slow-cooked masala, mirchi ka salan & raita',
    price: 299,
    tag: 'Bestseller',
    veg: false,
  },
  {
    id: 'dosa',
    name: 'Mysore Masala Dosa',
    description: 'Crisp ghee roast dosa with spiced potato filling & chutneys',
    price: 129,
    tag: 'South Indian',
    veg: true,
  },
  {
    id: 'butter-chicken',
    name: 'Butter Chicken Bowl',
    description: 'Chargrilled chicken in velvety tomato makhani gravy with jeera rice',
    price: 329,
    tag: 'Chef Special',
    veg: false,
  },
  {
    id: 'paneer-wrap',
    name: 'Smoked Paneer Tikka Wrap',
    description: 'Tandoori paneer, mint mayo, pickled onions in a flaky paratha',
    price: 199,
    tag: 'Quick Bite',
    veg: true,
  },
  {
    id: 'garlic-naan',
    name: 'Garlic Butter Naan (2 pcs)',
    description: 'Wood-fired flatbread brushed with roasted garlic butter',
    price: 89,
    tag: 'Sides',
    veg: true,
  },
  {
    id: 'mango-lassi',
    name: 'Alphonso Mango Lassi',
    description: 'Chilled thick yogurt blended with ripe Ratnagiri mango pulp',
    price: 99,
    tag: 'Drinks',
    veg: true,
  },
];

export const ORDER_STEPS = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];

export function getStatusBadgeClass(status) {
  switch (status) {
    case 'PLACED':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'ACCEPTED':
      return 'bg-sky-50 text-sky-800 border-sky-200';
    case 'READY':
      return 'bg-indigo-50 text-indigo-800 border-indigo-200';
    case 'PICKED_UP':
      return 'bg-purple-50 text-purple-800 border-purple-200';
    case 'DELIVERED':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    case 'CANCELLED':
    case 'ESCALATED_NO_RIDER':
      return 'bg-rose-50 text-rose-800 border-rose-200';
    case 'ASSIGNED':
    case 'PAID':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'SEARCHING':
    case 'OFFERED':
      return 'bg-orange-50 text-orange-800 border-orange-200';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200';
  }
}

// Move one straight-line step closer to target without overshooting
export function moveTowards(current, target, stepRatio = 0.25) {
  const dLat = target.lat - current.lat;
  const dLng = target.lng - current.lng;
  const distance = Math.hypot(dLat, dLng);
  if (distance < 0.0005) {
    return { lat: target.lat, lng: target.lng };
  }
  const minStep = 0.0012;
  const step = Math.max(distance * stepRatio, minStep);
  if (step >= distance) {
    return { lat: target.lat, lng: target.lng };
  }
  return {
    lat: Number((current.lat + (dLat / distance) * step).toFixed(6)),
    lng: Number((current.lng + (dLng / distance) * step).toFixed(6)),
  };
}
