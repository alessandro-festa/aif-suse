// Number and date formatting for the Token Factory pages (same rules as the tenant portal).
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat('en');
const usd = new Intl.NumberFormat('en', { style: 'currency', currency: 'USD' });

export const fmtTokens = (n: number): string => (n >= 10000 ? compact.format(n) : whole.format(n));
export const fmtInt = (n: number): string => whole.format(n);

export function fmtMoney(n: number): string {
  if (!n) return '$0.00';
  if (n < 0.01) return '<$0.01';

  return usd.format(n);
}

export const fmtPrice = (perM: number): string => (perM ? `$${ perM.toFixed(2) }` : '—');

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);

  return isNaN(+d) ? '—' : d.toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function fmtAgo(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;

  if (s < 60) return 'just now';
  if (s < 3600) return `${ Math.floor(s / 60) } min ago`;
  if (s < 86400) return `${ Math.floor(s / 3600) } h ago`;

  return `${ Math.floor(s / 86400) } d ago`;
}

export const shortDay = (date: string): string => new Date(`${ date }T00:00:00Z`).toLocaleDateString('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });

// AIWorkload phase → Rancher BadgeState colour and icon (same mapping as aif-ui).
export const phaseColor = (p: string): string => (p === 'Running' ? 'bg-success' : p === 'Failed' ? 'bg-error' : p === 'Degraded' ? 'bg-warning' : 'bg-info');
export const phaseIcon = (p: string): string => (p === 'Running' ? 'icon-checkmark' : p === 'Failed' ? 'icon-x' : p === 'Degraded' ? 'icon-warning' : p === 'Deploying' ? 'icon-spinner icon-spin' : 'icon-info');

// Model colours: categorical slots --tf-s1..--tf-s8 (style/tf.css, selected per theme). A model keeps
// its colour across every chart of a page: slots go to the models in name order, never by rank, and
// "auto (not recorded)" is neutral grey. Past eight models the rest share --tf-other.
export const MODEL_SLOTS = 8;
export const UNRECORDED_MODEL = 'auto (not recorded)';

export function modelColors(models: Iterable<string>): Record<string, string> {
  const named = [...new Set(models)].filter(m => m !== UNRECORDED_MODEL).sort((a, b) => a.localeCompare(b));
  const out: Record<string, string> = { [UNRECORDED_MODEL]: 'var(--tf-unrecorded)' };

  named.forEach((m, i) => {
    out[m] = i < MODEL_SLOTS ? `var(--tf-s${ i + 1 })` : 'var(--tf-other)';
  });

  return out;
}
