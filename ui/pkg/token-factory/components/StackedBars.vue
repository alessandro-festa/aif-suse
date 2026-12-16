<script setup lang="ts">
// Tokens per day (or minute) as stacked bars: thin bars, 4px rounded data end, 2px surface gap
// between segments, recessive grid, legend, per-bar hover tooltip and a table view.
// Default series: input below, output above (--tf-input / --tf-output, style/tf.css). With
// `series`, each bar stacks the total tokens of each series from `byModel` of the point
// (e.g. per model, colours from modelColors); the first series sits at the bottom.
import { computed, ref } from 'vue';
import type { Day, Totals } from '../services/token-factory';
import { fmtInt, fmtMoney, fmtTokens, shortDay } from '../utils/format';

export interface BarSeries { key: string; label: string; color: string }
type Point = Day & { byModel?: Record<string, Totals> };

const props = withDefaults(defineProps<{ days: Point[]; label?:(d: string) => string; title?: string; series?: BarSeries[] | null }>(), {
  label: undefined, title: 'Daily input and output tokens', series: null
});
const fmtLabel = (d: string) => (props.label ? props.label(d) : shortDay(d));
const showTable = ref(false);
const hover = ref<number | null>(null);

const IO: BarSeries[] = [
  { key: 'in', label: 'Input tokens', color: 'var(--tf-input)' },
  { key: 'out', label: 'Output tokens', color: 'var(--tf-output)' },
];
const legend = computed<BarSeries[]>(() => (props.series ? props.series : IO));

function values(d: Point): number[] {
  if (!props.series) return [d.promptTokens, d.completionTokens];

  return props.series.map(s => d.byModel?.[s.key]?.totalTokens || 0);
}

const W = 1000, H = 260, PAD_L = 48, PAD_B = 26, PAD_T = 10;
const plotW = W - PAD_L - 8;
const plotH = H - PAD_B - PAD_T;

function niceMax(v: number): number {
  if (v <= 0) return 1000;
  const p = Math.pow(10, Math.floor(Math.log10(v)));

  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;

  return 10 * p;
}
const max = computed(() => niceMax(Math.max(...props.days.map(d => values(d).reduce((a, b) => a + b, 0)), 0)));
const ticks = computed(() => [0, 0.25, 0.5, 0.75, 1].map(f => f * max.value));
const slot = computed(() => plotW / Math.max(props.days.length, 1));
const barW = computed(() => Math.max(3, Math.min(22, slot.value * 0.62)));
const y = (v: number) => PAD_T + plotH - (v / max.value) * plotH;

function topRounded(x: number, y0: number, w: number, h: number, r = 4): string {
  if (h <= 0) return '';
  r = Math.min(r, h, w / 2);

  return `M${ x },${ y0 + h }V${ y0 + r }Q${ x },${ y0 } ${ x + r },${ y0 }H${ x + w - r }Q${ x + w },${ y0 } ${ x + w },${ y0 + r }V${ y0 + h }Z`;
}

const bars = computed(() => props.days.map((d, i) => {
  const x = PAD_L + i * slot.value + (slot.value - barW.value) / 2;
  const hs = values(d).map(v => (v / max.value) * plotH);
  const last = hs.reduce((acc, h, j) => (h > 0 ? j : acc), -1);
  let top = PAD_T + plotH;
  const segs: { d: string; color: string; key: string }[] = [];

  hs.forEach((h, j) => {
    if (h <= 0) return;
    if (segs.length) top -= 2; // surface gap between segments
    const y0 = top - h;

    segs.push({
      key:   legend.value[j].key,
      color: legend.value[j].color,
      d:     j === last ? topRounded(x, y0, barW.value, h) : `M${ x },${ top }V${ y0 }H${ x + barW.value }V${ top }Z`,
    });
    top = y0;
  });

  return {
    d, x, segs, top
  };
}));
const labelEvery = computed(() => Math.ceil(props.days.length / 8));
const tip = computed(() => (hover.value === null ? null : bars.value[hover.value]));
const tipRows = computed(() => {
  if (!tip.value) return [];
  const v = values(tip.value.d);

  return legend.value.map((s, j) => ({ ...s, value: v[j] })).filter(r => !props.series || r.value > 0 || (tip.value?.d.byModel?.[r.key]?.requests || 0) > 0);
});
</script>

<template>
  <div class="tf-chart">
    <div class="legend">
      <span
        v-for="s in legend"
        :key="s.key"
      ><i
        class="swatch"
        :style="{ background: s.color }"
      /> {{ s.label }}</span>
      <span class="spacer" />
      <button
        class="btn btn-sm role-link"
        type="button"
        @click="showTable = !showTable"
      >
        {{ showTable ? 'Show chart' : 'Show table' }}
      </button>
    </div>

    <div
      v-if="!showTable"
      class="plot"
    >
      <svg
        :viewBox="`0 0 ${ W } ${ H }`"
        role="img"
        :aria-label="title"
        @mouseleave="hover = null"
      >
        <g
          v-for="t in ticks"
          :key="t"
        >
          <line
            :x1="PAD_L"
            :x2="W - 8"
            :y1="y(t)"
            :y2="y(t)"
            class="grid"
          />
          <text
            :x="PAD_L - 8"
            :y="y(t) + 4"
            class="axis"
            text-anchor="end"
          >{{ fmtTokens(t) }}</text>
        </g>
        <g
          v-for="(b, i) in bars"
          :key="b.d.date"
        >
          <path
            v-for="sg in b.segs"
            :key="sg.key"
            :d="sg.d"
            :style="{ fill: sg.color }"
            :opacity="hover === null || hover === i ? 1 : 0.45"
          />
          <text
            v-if="i % labelEvery === 0"
            :x="b.x + barW / 2"
            :y="H - 8"
            class="axis"
            text-anchor="middle"
          >{{ fmtLabel(b.d.date) }}</text>
          <rect
            :x="PAD_L + i * slot"
            :y="PAD_T"
            :width="slot"
            :height="plotH"
            fill="transparent"
            @mouseenter="hover = i"
          />
        </g>
      </svg>
      <div
        v-if="tip"
        class="tooltip"
        :style="{ left: `${ ((tip.x + barW / 2) / W) * 100 }%`, top: `${ (Math.max(tip.top, 40) / H) * 100 }%` }"
      >
        <div class="tt-date">
          {{ fmtLabel(tip.d.date) }}
        </div>
        <div
          v-for="r in tipRows"
          :key="r.key"
        >
          <i
            class="swatch"
            :style="{ background: r.color }"
          /> {{ series ? r.label : r.key === 'in' ? 'Input' : 'Output' }} <b>{{ fmtInt(r.value) }}</b>
          <template v-if="series && tip.d.byModel?.[r.key]">
            <span class="tt-sub">· {{ fmtInt(tip.d.byModel[r.key].requests) }} req</span>
          </template>
        </div>
        <div class="tt-foot">
          {{ fmtInt(tip.d.requests) }} requests · {{ fmtMoney(tip.d.spend) }}
        </div>
      </div>
    </div>

    <table
      v-else
      class="sortable-table"
    >
      <thead>
        <tr>
          <th>Date</th>
          <template v-if="series">
            <th
              v-for="s in series"
              :key="s.key"
              class="num"
            >
              {{ s.label }}
            </th>
          </template>
          <template v-else>
            <th class="num">
              Input
            </th><th class="num">
              Output
            </th>
          </template>
          <th class="num">
            Requests
          </th><th class="num">
            Spend
          </th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="d in [...days].reverse()"
          :key="d.date"
        >
          <td>{{ fmtLabel(d.date) }}</td>
          <template v-if="series">
            <td
              v-for="s in series"
              :key="s.key"
              class="num"
            >
              {{ fmtInt(d.byModel?.[s.key]?.totalTokens || 0) }}
            </td>
          </template>
          <template v-else>
            <td class="num">
              {{ fmtInt(d.promptTokens) }}
            </td><td class="num">
              {{ fmtInt(d.completionTokens) }}
            </td>
          </template>
          <td class="num">
            {{ fmtInt(d.requests) }}
          </td><td class="num">
            {{ fmtMoney(d.spend) }}
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.legend { display: flex; flex-wrap: wrap; gap: 6px 16px; align-items: center; font-size: 12px; color: var(--muted); margin-bottom: 6px; }
.legend span { display: inline-flex; align-items: center; gap: 6px; }
.spacer { flex: 1; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 3px; }
.tt-sub { color: var(--muted); }
.plot { position: relative; }
svg { width: 100%; height: auto; display: block; }
.grid { stroke: var(--border); stroke-width: 1; }
.axis { fill: var(--muted); font-size: 11px; }
.tooltip {
  position: absolute; transform: translate(-50%, calc(-100% - 10px)); pointer-events: none; z-index: 2;
  background: var(--box-bg); border: 1px solid var(--border); border-radius: 6px; box-shadow: 0 4px 14px rgba(0,0,0,.15);
  padding: 8px 10px; font-size: 12px; white-space: nowrap; color: var(--body-text);
}
.tooltip div { display: flex; gap: 6px; align-items: center; }
.tt-date { font-weight: 600; margin-bottom: 3px; }
.tt-foot { color: var(--muted); margin-top: 3px; }
table { width: 100%; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
</style>
