import { ref, onUnmounted, getCurrentInstance } from 'vue';

export const ACTIVE_POLL_MS = 5000;
export const IDLE_POLL_MS   = 15000;

/**
 * Polls `load` like Helix Studio: every 5 s while `isActive(result)` (a job
 * is still running), every 15 s otherwise. Stops when the component unmounts.
 */
export function useJobPolling<T>(load: () => Promise<T>, isActive: (result: T) => boolean) {
  const data    = ref<T | null>(null) as { value: T | null };
  const error   = ref<string | null>(null);
  const running = ref(false);
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function tick() {
    let delay = IDLE_POLL_MS;
    try {
      const result = await load();
      data.value = result;
      error.value = null;
      if (isActive(result)) delay = ACTIVE_POLL_MS;
    } catch (e: any) {
      error.value = e?.message || 'Polling failed';
    }
    if (running.value) timer = setTimeout(tick, delay);
  }

  function start() {
    if (running.value) return;
    running.value = true;
    void tick();
  }

  function stop() {
    running.value = false;
    if (timer) clearTimeout(timer);
    timer = null;
  }

  if (getCurrentInstance()) onUnmounted(stop);

  return { data, error, running, start, stop };
}
