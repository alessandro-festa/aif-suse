<script setup lang="ts">
// Shows a secret (access code) once, with copy. It is never stored by the UI.
import { ref } from 'vue';

const props = defineProps<{ value: string; label: string }>();
const copied = ref(false);

async function copy() {
  await navigator.clipboard.writeText(props.value);
  copied.value = true;
  setTimeout(() => (copied.value = false), 1500);
}
</script>

<template>
  <div class="secret-once">
    <label class="text-label">{{ label }}</label>
    <div class="row">
      <code>{{ value }}</code>
      <button
        class="btn btn-sm role-secondary"
        type="button"
        @click="copy"
      >
        {{ copied ? 'Copied' : 'Copy' }}
      </button>
    </div>
    <p class="text-muted hint">
      Shown once. Only its SHA-256 is stored; issue a new code if it is lost.
    </p>
  </div>
</template>

<style scoped>
.row { display: flex; gap: 10px; align-items: center; margin-top: 4px; }
code { font-size: 15px; padding: 8px 12px; border: 1px solid var(--border); border-radius: 4px; background: var(--body-bg); letter-spacing: .5px; user-select: all; }
.hint { font-size: 12px; margin-top: 6px; }
</style>
