<script setup lang="ts">
// Month-to-date tokens against a tenant's monthly cap. Status colours always come with an
// icon and a label, never colour alone.
import { computed } from 'vue';
import { fmtTokens } from '../utils/format';

const props = defineProps<{ used: number; cap: number; projected: number; compact?: boolean }>();
const pct = computed(() => (props.cap > 0 ? (100 * props.used) / props.cap : 0));
const projPct = computed(() => (props.cap > 0 ? Math.min(100, (100 * props.projected) / props.cap) : 0));
const state = computed(() => {
  if (!props.cap) return { cls: 'none', icon: '', label: 'No cap' };
  if (pct.value >= 100) return { cls: 'critical', icon: '⛔', label: 'Cap reached' };
  if (pct.value >= 80) return { cls: 'warning', icon: '⚠', label: 'Near cap' };
  if (props.projected > props.cap) return { cls: 'warning', icon: '↗', label: 'Projected over' };

  return { cls: 'good', icon: '✓', label: 'Within cap' };
});
</script>

<template>
  <div class="meter">
    <div
      v-if="cap"
      class="track"
      role="meter"
      :aria-valuenow="Math.round(pct)"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-label="`${ Math.round(pct) }% of monthly token cap`"
    >
      <div
        class="proj"
        :style="{ width: projPct + '%' }"
      />
      <div
        class="fill"
        :class="state.cls"
        :style="{ width: Math.min(100, pct) + '%' }"
      />
    </div>
    <div class="caption">
      <span
        class="status"
        :class="state.cls"
      ><span aria-hidden="true">{{ state.icon }}</span> {{ state.label }}</span>
      <span
        v-if="cap"
        class="text-muted"
      >{{ fmtTokens(used) }} / {{ fmtTokens(cap) }}<template v-if="!compact"> · projected {{ fmtTokens(projected) }}</template></span>
    </div>
  </div>
</template>

<style scoped>
.meter { min-width: 150px; }
.track { position: relative; height: 6px; border-radius: 99px; background: var(--border); overflow: hidden; }
.fill, .proj { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 99px; }
.proj { background: repeating-linear-gradient(135deg, var(--muted) 0 2px, transparent 2px 5px); opacity: .45; }
.fill.good { background: var(--success); }
.fill.warning { background: var(--warning); }
.fill.critical { background: var(--error); }
.caption { display: flex; justify-content: space-between; gap: 8px; margin-top: 4px; font-size: 12px; flex-wrap: wrap; }
.status.warning { color: var(--warning); }
.status.critical { color: var(--error); }
.status.good { color: var(--success); }
.status.none { color: var(--muted); }
</style>
