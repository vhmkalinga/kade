const number = new Intl.NumberFormat('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const money = (cents) => `Rs ${number.format(cents / 100)}`;

/** "125.50" -> 12550; returns null for anything that is not a non-negative amount. */
export function parseMoney(text) {
  const t = String(text).replace(/[,\s]|Rs\.?/gi, '');
  if (!/^\d+(\.\d{0,2})?$/.test(t)) return null;
  const [whole, frac = ''] = t.split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

export function ago(ms, now = Date.now()) {
  const s = Math.round((now - ms) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

export const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export const startOfDay = (ms = Date.now()) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/** Short, stable label for a device id. */
export const deviceLabel = (node) => node.split('.')[0].slice(0, 6).toUpperCase();
