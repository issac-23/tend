import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, type Habit } from '../db';
import { notifEnabled, setNotifEnabled, notifHour, setNotifHour, requestNotifPermission, registerPeriodicSync } from '../lib/notify';
import { Download, Upload, Bell, ArchiveRestore, Trash2, RefreshCw } from 'lucide-react';
import { restoreBackup } from '../lib/backup';
import { getSyncKey, setSyncKey, clearSyncKey, maskKey, habitsShared, setHabitsShared } from '../lib/sync/key';
import { testKey, type KeyTest } from '../lib/sync/client';
import { claimHabitList, type HabitOutcome } from '../lib/sync/habits';
import { setStatus, useSyncStatus } from '../lib/sync/status';
import { disablePush, enablePush, getPushState, type PushResult, type PushState } from '../lib/push';
import HabitReorderList from '../components/HabitReorderList';

const TEST_COPY: Record<KeyTest | 'testing', string> = {
  testing: 'Testing...',
  ok: 'Connected. The key works.',
  'wrong-key': 'Wrong key. Check it and paste again.',
  offline: "Can't reach the server. You're offline, or it timed out.",
  error: "The server answered with an error. Sync may not be set up yet, or try again in a minute.",
};

const HABITS_COPY: Record<HabitOutcome, string> = {
  ok: 'Habits are in sync.',
  offline: 'Offline. Changes are saved and sent later.',
  unauthorized: 'Key not accepted.',
  error: "Couldn't reach sync, will retry.",
  'other-list': 'The server already has a habit list, maybe an earlier one from this phone. Nothing is shared from here yet.',
  off: 'Syncing...',
  'no-key': 'Syncing...',
};

function ShareHabits() {
  const [on, setOn] = useState(habitsShared());
  const { habits } = useSyncStatus();

  function toggle() {
    setHabitsShared(!on);
    setOn(habitsShared());
  }

  async function takeOver() {
    await claimHabitList(db);
    setStatus({ habits: null });
  }

  return (
    <div className="mt-4">
      <div className="flex items-center justify-between mb-1">
        <span id="share-habits" className="text-sm">Share habits with my laptop</span>
        <button
          onClick={toggle}
          className={`relative w-11 h-6 rounded-full transition-colors ${on ? 'bg-white' : 'bg-surface2'}`}
          aria-pressed={on}
          aria-labelledby="share-habits"
        >
          <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform ${on ? 'bg-black translate-x-5' : 'bg-muted translate-x-0'}`} />
        </button>
      </div>
      <p className="text-[11px] text-muted leading-relaxed">
        Habit names and the last 31 days go to your private server. Turn it on on one device only.
      </p>
      {on && <p role="status" className="text-[11px] text-muted mt-2">{HABITS_COPY[habits ?? 'off']}</p>}
      {on && habits === 'other-list' && (
        <>
          <p className="text-[11px] text-muted mt-1 leading-relaxed">
            First turn sharing off on any other phone or browser, or the two lists keep replacing each other.
          </p>
          <button onClick={takeOver} className="mt-2 px-4 py-2.5 rounded-xl bg-surface2 text-sm active:scale-95 transition-transform">
            Use this phone's habits instead
          </button>
        </>
      )}
    </div>
  );
}

function DriftSync() {
  const [saved, setSaved] = useState(getSyncKey());
  const [draft, setDraft] = useState('');
  const [result, setResult] = useState<KeyTest | 'testing' | null>(null);

  function save() {
    if (!draft.trim()) return;
    setSyncKey(draft);
    setSaved(getSyncKey());
    setDraft('');
    setResult(null);
  }

  async function test() {
    setResult('testing');
    setResult(await testKey(saved));
  }

  function remove() {
    if (!confirm('Remove the sync key from this device? Your to-dos stay here, they just stop syncing.')) return;
    clearSyncKey();
    setSaved('');
    setResult(null);
  }

  return (
    <section className="bg-surface rounded-2xl p-4 mb-4">
      <div className="text-xs uppercase tracking-wider text-muted mb-2">drift sync</div>
      <p className="text-[11px] text-muted mb-3 leading-relaxed">
        Paste this device's key to share your To-do list with drift on your computer. The key is kept on this device only.
        With a key saved, tend also sends a weekly summary to your private server: habit names, totals and notes.
      </p>
      {saved ? (
        <>
          <div className="flex items-center gap-2">
            <code className="flex-1 min-w-0 bg-surface2 rounded-xl px-3 py-2.5 text-sm tracking-wider truncate" aria-label="Saved key, masked">
              {maskKey(saved)}
            </code>
            <button
              onClick={test}
              disabled={result === 'testing'}
              className="px-3 py-2.5 rounded-xl bg-surface2 text-sm flex items-center gap-1.5 active:scale-95 transition-transform disabled:opacity-50"
            >
              <RefreshCw size={13} /> Test
            </button>
            <button
              onClick={remove}
              className="w-10 h-10 rounded-xl text-red-400/80 flex items-center justify-center active:scale-90 transition-transform"
              aria-label="Remove sync key"
              title="Remove key"
            >
              <Trash2 size={15} />
            </button>
          </div>
          {result && (
            <p role="status" className={`text-[11px] mt-2 ${result === 'ok' ? 'text-emerald-400' : result === 'testing' ? 'text-muted' : 'text-red-400'}`}>
              {TEST_COPY[result]}
            </p>
          )}
          <ShareHabits />
        </>
      ) : (
        <div className="flex gap-2">
          <input
            type="password"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && save()}
            placeholder="paste key"
            aria-label="drift sync key"
            className="flex-1 min-w-0 bg-surface2 rounded-xl px-3 py-2.5 text-sm placeholder:text-muted focus:outline-none focus:ring-1 focus:ring-white/30"
          />
          <button
            onClick={save}
            disabled={!draft.trim()}
            className="px-4 rounded-xl bg-white text-black text-sm font-medium active:scale-95 transition-transform disabled:opacity-30"
          >
            Save
          </button>
        </div>
      )}
    </section>
  );
}

const PUSH_COPY: Record<PushResult, string> = {
  ok: 'On. Reminders arrive even when tend is closed.',
  unsupported: "This browser can't receive them. On iPhone, add tend to the home screen first.",
  denied: 'Notifications are blocked for tend. Allow them in the browser or phone settings.',
  'no-key': 'Save a sync key first.',
  'wrong-key': 'The server rejected this key.',
  'not-configured': "The server isn't set up for reminders yet.",
  offline: "Couldn't reach the server. Try again when you're online.",
  error: 'Something went wrong. Try again in a minute.',
};

function ServerReminders() {
  const [state, setState] = useState<PushState | 'checking'>('checking');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getPushState().then(setState);
  }, []);

  async function toggle() {
    setBusy(true);
    setMsg('');
    if (state === 'on') {
      await disablePush(getSyncKey());
    } else {
      const r = await enablePush(getSyncKey());
      setMsg(PUSH_COPY[r]);
    }
    setState(await getPushState());
    setBusy(false);
  }

  return (
    <section className="bg-surface rounded-2xl p-4 mb-4">
      <div className="text-xs uppercase tracking-wider text-muted mb-2">To-do reminders</div>
      <p className="text-[11px] text-muted mb-3 leading-relaxed">
        A few times a day the server sends a notification listing your open to-dos, whether or not tend is open.
      </p>
      <button
        onClick={toggle}
        disabled={busy || state === 'checking' || state === 'unsupported' || state === 'blocked'}
        className="px-4 py-2.5 rounded-xl bg-surface2 text-sm active:scale-95 transition-transform disabled:opacity-50"
      >
        {state === 'on' ? 'Turn off' : 'Turn on'}
      </button>
      {state === 'unsupported' && <p className="text-[11px] text-muted mt-2">{PUSH_COPY.unsupported}</p>}
      {state === 'blocked' && <p className="text-[11px] text-red-400 mt-2">{PUSH_COPY.denied}</p>}
      {msg && <p role="status" className={`text-[11px] mt-2 ${msg === PUSH_COPY.ok ? 'text-emerald-400' : 'text-red-400'}`}>{msg}</p>}
    </section>
  );
}

export default function Settings() {
  const habits = useLiveQuery(() => db.habits.filter((h) => !h.archivedAt && !h.onDeckAt).sortBy('order'));
  const archived = useLiveQuery(() => db.habits.filter((h) => !!h.archivedAt).toArray());
  const [notif, setNotif] = useState(notifEnabled());
  const [hour, setHour] = useState(notifHour());
  const [permission, setPermission] = useState<NotificationPermission>(
    'Notification' in window ? Notification.permission : 'denied'
  );

  async function toggleNotif() {
    const next = !notif;
    if (next) {
      const p = await requestNotifPermission();
      setPermission(p);
      if (p !== 'granted') return;
      await registerPeriodicSync();
    }
    setNotif(next);
    setNotifEnabled(next);
  }

  function onHourChange(h: number) {
    setHour(h);
    setNotifHour(h);
  }

  async function exportJson() {
    const [hs, es] = await Promise.all([db.habits.toArray(), db.entries.toArray()]);
    const blob = new Blob([JSON.stringify({ habits: hs, entries: es, exportedAt: new Date().toISOString() }, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tend-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function restoreHabit(h: Habit) {
    if (!h.id) return;
    const count = await db.habits.filter((x) => !x.archivedAt && !x.onDeckAt).count();
    await db.habits.update(h.id, { archivedAt: undefined, order: count });
  }

  async function purgeArchived(h: Habit) {
    if (!h.id) return;
    if (!confirm(`Delete "${h.name}" forever? This wipes every entry and tap. There's no undo.`)) return;
    await db.transaction('rw', db.habits, db.entries, db.taps, async () => {
      await db.entries.where('habitId').equals(h.id!).delete();
      await db.taps.where('habitId').equals(h.id!).delete();
      await db.habits.delete(h.id!);
    });
  }

  async function importJson(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    try {
      const data = JSON.parse(text);
      if (!Array.isArray(data.habits) || !Array.isArray(data.entries)) throw new Error('bad format');
      const comesBack = habitsShared() ? ' Days from the last 31 that are missing from the file come back from the server.' : '';
      if (!confirm(`Replace current data with ${data.habits.length} habits and ${data.entries.length} entries?${comesBack}`)) return;
      await restoreBackup(db, data);
      alert('Imported.');
    } catch (err) {
      alert('Could not import: ' + (err instanceof Error ? err.message : 'unknown error'));
    } finally {
      e.target.value = '';
    }
  }

  return (
    <div className="px-4 pt-6 animate-fade-in">
      <h1 className="text-2xl font-medium mb-5">Settings</h1>

      <section className="bg-surface rounded-2xl p-4 mb-4">
        <div className="text-xs uppercase tracking-wider text-muted mb-2">Habits</div>
        <p className="text-[11px] text-muted mb-3">Drag to reorder.</p>
        {habits ? <HabitReorderList habits={habits} /> : null}
      </section>

      <section className="bg-surface rounded-2xl p-4 mb-4">
        <div className="flex items-center justify-between mb-1">
          <div className="text-xs uppercase tracking-wider text-muted">Daily reminder</div>
          <button
            onClick={toggleNotif}
            className={`relative w-11 h-6 rounded-full transition-colors ${notif && permission === 'granted' ? 'bg-white' : 'bg-surface2'}`}
            aria-pressed={notif}
          >
            <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform ${notif && permission === 'granted' ? 'bg-black translate-x-5' : 'bg-muted translate-x-0'}`} />
          </button>
        </div>
        <p className="text-[11px] text-muted mb-3 flex items-center gap-1">
          <Bell size={11} /> If habits are still pending after this hour, you'll get a nudge.
        </p>
        <div className="flex items-center gap-2">
          <label className="text-xs text-muted">From</label>
          <select
            value={hour}
            onChange={(e) => onHourChange(parseInt(e.target.value))}
            disabled={!notif || permission !== 'granted'}
            className="bg-surface2 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-white/30 disabled:opacity-50"
          >
            {Array.from({ length: 24 }).map((_, h) => (
              <option key={h} value={h}>{h.toString().padStart(2, '0')}:00</option>
            ))}
          </select>
        </div>
        {permission === 'denied' && (
          <p className="text-[11px] text-red-400 mt-2">Notifications are blocked. Enable in your browser settings.</p>
        )}
        <p className="text-[11px] text-muted mt-2 leading-relaxed">
          Most reliable while the app is open. Android Chrome can also fire when it's closed if you've installed tend as an app.
        </p>
      </section>

      <DriftSync />
      {getSyncKey() && <ServerReminders />}

      {archived && archived.length > 0 && (
        <section className="bg-surface rounded-2xl p-4 mb-4">
          <div className="text-xs uppercase tracking-wider text-muted mb-3">Archived</div>
          <ul className="space-y-2">
            {archived.map((h) => (
              <li key={h.id} className="flex items-center gap-2 bg-surface2 rounded-xl p-2.5">
                <span className="text-lg">{h.emoji}</span>
                <span className="text-sm flex-1 truncate">{h.name}</span>
                <button
                  onClick={() => restoreHabit(h)}
                  className="px-2.5 py-1.5 rounded-lg bg-white/10 text-text text-[11px] flex items-center gap-1 active:scale-95 transition-transform"
                  aria-label={`Restore ${h.name}`}
                >
                  <ArchiveRestore size={12} /> Restore
                </button>
                <button
                  onClick={() => purgeArchived(h)}
                  className="w-8 h-8 rounded-lg text-red-400/70 flex items-center justify-center active:scale-90 transition-transform"
                  aria-label={`Delete ${h.name} permanently`}
                  title="Delete permanently"
                >
                  <Trash2 size={14} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="bg-surface rounded-2xl p-4 mb-4">
        <div className="text-xs uppercase tracking-wider text-muted mb-3">Backup</div>
        <div className="flex gap-2">
          <button
            onClick={exportJson}
            className="flex-1 py-2.5 rounded-xl bg-surface2 text-sm flex items-center justify-center gap-2 active:scale-95 transition-transform"
          >
            <Download size={14} /> Export JSON
          </button>
          <label className="flex-1 py-2.5 rounded-xl bg-surface2 text-sm flex items-center justify-center gap-2 cursor-pointer active:scale-95 transition-transform">
            <Upload size={14} /> Import
            <input type="file" accept="application/json" onChange={importJson} className="hidden" />
          </label>
        </div>
        <p className="text-[11px] text-muted mt-3 leading-relaxed">
          Your data lives in this browser's storage. Export regularly so you don't lose it.
        </p>
      </section>

      <p className="text-[11px] text-muted text-center mt-6">tend · v0.3</p>
    </div>
  );
}
