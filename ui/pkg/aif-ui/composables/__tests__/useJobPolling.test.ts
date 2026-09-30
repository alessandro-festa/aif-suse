import { describe, it, expect, vi, afterEach } from 'vitest';
import { useJobPolling, ACTIVE_POLL_MS, IDLE_POLL_MS } from '../useJobPolling';

afterEach(() => vi.useRealTimers());

describe('useJobPolling', () => {
  it('polls every 5 s while active and every 15 s when idle, until stopped', async () => {
    vi.useFakeTimers();
    const results = ['active', 'completed', 'completed'];
    const load = vi.fn().mockImplementation(() => Promise.resolve(results.shift()));
    const poll = useJobPolling(load, s => s === 'active');

    poll.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(1);
    expect(poll.data.value).toBe('active');

    await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS);
    expect(load).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(IDLE_POLL_MS - ACTIVE_POLL_MS);
    expect(load).toHaveBeenCalledTimes(3);

    poll.stop();
    await vi.advanceTimersByTimeAsync(IDLE_POLL_MS * 2);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('keeps polling after an error and exposes it', async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue('ok');
    const poll = useJobPolling(load, () => false);
    poll.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.error.value).toBe('boom');
    await vi.advanceTimersByTimeAsync(IDLE_POLL_MS);
    expect(poll.error.value).toBeNull();
    poll.stop();
  });
});
