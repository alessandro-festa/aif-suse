<script setup lang="ts">
// Daily tokens as stacked bars (input below, output above): thin bars, 4px rounded data
// end, 2px surface gap between segments, recessive grid, legend for the two series,
// per-bar hover tooltip and a table view. Colours come from --tf-input / --tf-output,
// chosen per theme in style/tf.css.
import { computed, ref } from 'vue';
import type { Day } from '../services/token-factory';
import { fmtInt, fmtMoney, fmtTokens, shortDay } from '../utils/format';

const props = withDefaults(defineProps<{ days: Day[]; label?:(d: string) => string; title?: string }>(), { label: undefined, title: 'Daily input and output tokens' });
const fmtLabel = (d: string) => (props.label ? props.label(d) : shortDay(d));
const showTable = ref(false);
const hover = ref<number | null>(null);

const W = 1000, H = 260, PAD_L = 48, PAD_B = 26, PAD_T = 10;
const plotW = W - PAD_L - 8;
const plotH = H - PAD_B - PAD_T;

function niceMax(v: number): number {
  if (v <= 0) return 1000;
  const p = Math.pow(10, Math.floor(Math.log10(v)));

  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;

  return 10 * p;
}
const max = computed(() => niceMax(Math.max(...props.days.map(d => d.totalTokens), 0)));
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
  const inH = (d.promptTokens / max.value) * plotH;
  const outH = (d.completionTokens / max.value) * plotH;
  const gap = inH > 0 && outH > 0 ? 2 : 0;
  const base = PAD_T + plotH;

  return {
    d,
    x,
    input:  inH > 0 ? (outH > 0 ? `M${ x },${ base }V${ base - inH }H${ x + barW.value }V${ base }Z` : topRounded(x, base - inH, barW.value, inH)) : '',
    output: topRounded(x, base - inH - gap - outH, barW.value, outH),
    top:    base - inH - gap - outH,
  };
}));
const labelEvery = computed(() => Math.ceil(props.days.length / 8));
const tip = computed(() => (hover.value === null ? null : bars.value[hover.value]));
</script>

<template>
  <div class="tf-chart">
    <div class="legend">
      <span><i class="swatch in" /> Input tokens</span>
      <span><i class="swatch out" /> Output tokens</span>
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
            :d="b.input"
            class="in"
            :opacity="hover === null || hover === i ? 1 : 0.45"
          />
          <path
            :d="b.output"
            class="out"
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
        <div><i class="swatch in" /> Input <b>{{ fmtInt(tip.d.promptTokens) }}</b></div>
        <div><i class="swatch out" /> Output <b>{{ fmtInt(tip.d.completionTokens) }}</b></div>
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
          <th>Date</th><th class="num">
            Input
          </th><th class="num">
            Output
          </th><th class="num">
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
          <td>{{ fmtLabel(d.date) }}</td><td class="num">
            {{ fmtInt(d.promptTokens) }}
          </td><td class="num">
            {{ fmtInt(d.completionTokens) }}
          </td>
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
.legend { display: flex; gap: 16px; align-items: center; font-size: 12px; color: var(--muted); margin-bottom: 6px; }
.legend span { display: inline-flex; align-items: center; gap: 6px; }
.spacer { flex: 1; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 3px; }
.swatch.in, path.in { background: var(--tf-input); fill: var(--tf-input); }
.swatch.out, path.out { background: var(--tf-output); fill: var(--tf-output); }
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
