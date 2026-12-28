import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TendDB } from '../db';
import { FULL_SYNC_MS } from '../lib/sync/config';
import { clearSyncKey, setSyncKey } from '../lib/sync/key';
import { startSync } from '../lib/sync/scheduler';
import { getStatus } from '../lib/sync/status';
import { FakeApi } from './fakeApi';

describe('startSync cursor', () => {
  let api: FakeApi;
  let stop: () => void;
  // The cycle is over, so its reply and cursor are saved.
  const settled = () => vi.waitFor(() => expect(getStatus().syncing).toBe(false));
  const online = async () => {
    const before = api.sinces.length;
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(api.sinces.length).toBe(before + 1));
    await settled();
  };

  beforeEach(() => {
    api = new FakeApi();
    api.merge({ id: 'a', title: 'a', category: 'life', status: 'todo', createdAt: '2026-06-01T12:00:00.000Z', updatedAt: '2026-06-01T12:00:00.000Z', deletedAt: null });
    vi.stubGlobal('fetch', api.fetch);
    setSyncKey('test-key');
  });
  afterEach(() => {
    stop();
    clearSyncKey();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('is kept between cycles and starts over on a new key and once a day', async () => {
    stop = startSync(new TendDB(`scheduler-${Date.now()}`));
    await vi.waitFor(() => expect(api.sinces).toEqual(['0']));
    await settled();
    await online();
    expect(api.sinces.at(-1)).toBe('1');

    setSyncKey('test-key');
    await vi.waitFor(() => expect(api.sinces).toHaveLength(3));
    expect(api.sinces.at(-1)).toBe('0');
    await settled();
    await online();
    expect(api.sinces.at(-1)).toBe('1');

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + FULL_SYNC_MS + 1000);
    await online();
    expect(api.sinces.at(-1)).toBe('0');
  });
});
