import { useMemo, useState, useSyncExternalStore } from 'react';
import { listIssues } from '@kade/core';
import { SellView } from './views/SellView.jsx';
import { StockView } from './views/StockView.jsx';
import { SalesView } from './views/SalesView.jsx';
import { SyncView } from './views/SyncView.jsx';
import { ago } from './format.js';

const TABS = [
  ['sell', 'Sell'],
  ['stock', 'Stock'],
  ['sales', 'Sales'],
  ['sync', 'Sync'],
];

function statusLine(status) {
  const pending = status.pending ? ` · ${status.pending} waiting` : '';
  switch (status.phase) {
    case 'syncing':
      return ['busy', `Syncing${pending}`];
    case 'offline':
      return ['offline', `Offline${pending}`];
    case 'error':
      return ['error', `Sync error${pending}`];
    case 'unauthorized':
      return ['error', 'Device not paired'];
    case 'unconfigured':
      return ['offline', `Local only${pending}`];
    default:
      if (status.pending) return ['busy', `${status.pending} waiting to sync`];
      return ['ok', status.lastSyncAt ? `Synced ${ago(status.lastSyncAt)}` : 'Ready'];
  }
}

export function App({ runtime }) {
  const { client } = runtime;
  const snap = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const [tab, setTab] = useState('sell');
  const [error, setError] = useState(null);
  const issues = useMemo(() => listIssues(snap.state), [snap]);

  /** Run a command; surface validation errors instead of throwing into React. */
  const run = async (command, ...args) => {
    try {
      setError(null);
      return await client.commit(command, ...args);
    } catch (err) {
      setError(err.message);
      return null;
    }
  };

  const [tone, label] = statusLine(snap.status);
  const props = { snap, run, runtime };

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <span className="logo" aria-hidden>◆</span> Kade
        </div>
        <button className={`pill ${tone}`} onClick={() => setTab('sync')} title="Sync details">
          <span className="dot" /> {label}
        </button>
      </header>

      {error && (
        <div className="banner error" role="alert">
          {error} <button onClick={() => setError(null)}>Dismiss</button>
        </div>
      )}

      <main className="content">
        {tab === 'sell' && <SellView {...props} />}
        {tab === 'stock' && <StockView {...props} issues={issues} />}
        {tab === 'sales' && <SalesView {...props} />}
        {tab === 'sync' && <SyncView {...props} />}
      </main>

      <nav className="tabs">
        {TABS.map(([id, name]) => (
          <button key={id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>
            {name}
            {id === 'stock' && issues.length > 0 && <span className="badge">{issues.length}</span>}
            {id === 'sync' && snap.status.pending > 0 && <span className="badge muted">{snap.status.pending}</span>}
          </button>
        ))}
      </nav>
    </div>
  );
}
