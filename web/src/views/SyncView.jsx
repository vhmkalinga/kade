import { useEffect, useState } from 'react';
import { ago, deviceLabel } from '../format.js';
import { loadSettings } from '../runtime.js';

export function SyncView({ snap, runtime }) {
  const { client } = runtime;
  const { status } = snap;
  const [settings, setSettings] = useState(loadSettings);
  const [form, setForm] = useState({ serverUrl: settings.serverUrl, token: settings.token });
  const [devices, setDevices] = useState(null);

  useEffect(() => {
    if (!settings.token || settings.simulateOffline) return setDevices(null);
    let live = true;
    runtime.fetchDevices().then((d) => live && setDevices(d), () => live && setDevices(null));
    return () => {
      live = false;
    };
  }, [runtime, settings, status.lastSyncAt]);

  const apply = (patch) => setSettings(runtime.applySettings(patch));

  return (
    <section className="sync">
      <div className="card">
        <h2>This device</h2>
        <dl>
          <dt>Device</dt>
          <dd>
            <code>{deviceLabel(snap.deviceId)}</code> <span className="muted">({snap.deviceId})</span>
          </dd>
          <dt>State</dt>
          <dd>{status.phase}{status.error ? `: ${status.error}` : ''}</dd>
          <dt>Waiting to send</dt>
          <dd>{status.pending} changes</dd>
          <dt>Last sync</dt>
          <dd>{status.lastSyncAt ? ago(status.lastSyncAt) : 'never'}</dd>
          <dt>Changes stored</dt>
          <dd>{snap.state.seen.size}</dd>
        </dl>
        <div className="actions">
          <button className="primary" onClick={() => client.sync()} disabled={!settings.token}>Sync now</button>
          <label className="toggle">
            <input
              type="checkbox"
              checked={settings.simulateOffline}
              onChange={(e) => {
                apply({ simulateOffline: e.target.checked });
                if (!e.target.checked) client.scheduleSync(0);
              }}
            />
            Simulate no connection
          </label>
        </div>
        <p className="hint">
          Everything works without a connection. Sales and stock changes are saved on this device first and sent when the
          server can be reached. Turn on “Simulate no connection” in two browser windows, make changes in both, then turn
          it off to watch them merge.
        </p>
      </div>

      {status.rejected.length > 0 && (
        <div className="card warn">
          <h2>Changes the server refused</h2>
          <ul>
            {status.rejected.map((r) => (
              <li key={r.id}>{r.reason}</li>
            ))}
          </ul>
          <p className="hint">They were removed from this device. Check that the date and time on this device are correct.</p>
        </div>
      )}

      {devices && (
        <div className="card">
          <h2>Devices in this shop</h2>
          <table className="moves">
            <thead>
              <tr><th>Device</th><th>Last seen</th><th>Sent</th><th>Behind</th></tr>
            </thead>
            <tbody>
              {devices.devices.map((d) => (
                <tr key={d.id}>
                  <td>
                    <code>{deviceLabel(d.id)}</code>
                    {d.id === snap.deviceId && <span className="tag">this one</span>}
                  </td>
                  <td>{ago(d.lastSeen)}</td>
                  <td>{d.pushed}</td>
                  <td>{d.behind}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <form
        className="card form"
        onSubmit={(e) => {
          e.preventDefault();
          apply({ serverUrl: form.serverUrl.trim(), token: form.token.trim() });
        }}
      >
        <h2>Server</h2>
        <label>Server address<input value={form.serverUrl} onChange={(e) => setForm({ ...form, serverUrl: e.target.value })} /></label>
        <label>
          Shop token
          <input type="password" value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} autoComplete="off" />
        </label>
        <button className="primary" type="submit">Save and sync</button>
        <p className="hint">Opening the pairing link the server prints fills this in for you.</p>
      </form>
    </section>
  );
}
