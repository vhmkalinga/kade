import { useMemo } from 'react';
import { commands, listSales, salesSummary } from '@kade/core';
import { deviceLabel, money, startOfDay, time } from '../format.js';

export function SalesView({ snap, run }) {
  const sales = useMemo(() => listSales(snap.state).slice(0, 200), [snap]);
  const today = useMemo(() => salesSummary(snap.state, startOfDay()), [snap]);

  return (
    <section className="sales">
      <div className="summary">
        <div>
          <span className="muted">Today, all devices</span>
          <strong>{money(today.totalCents)}</strong>
        </div>
        <div>
          <span className="muted">Sales</span>
          <strong>{today.count}</strong>
        </div>
      </div>

      <ul className="list">
        {sales.map((s) => (
          <li key={s.id} className={s.voided ? 'voided' : ''}>
            <div className="sale-head">
              <span>
                {new Date(s.at).toDateString() === new Date().toDateString() ? time(s.at) : new Date(s.at).toLocaleString()}
                <span className="tag">{deviceLabel(s.node)}</span>
                {s.voided && <span className="tag warn">voided</span>}
              </span>
              <b>{money(s.totalCents)}</b>
            </div>
            <p className="muted lines">{s.lines.map((l) => `${l.qty} × ${l.name}`).join(', ')}</p>
            {!s.voided && (
              <button
                className="link danger"
                onClick={() => confirm('Void this sale and put the items back in stock?') && run(commands.voidSale, s.id, 'voided at till')}
              >
                Void
              </button>
            )}
          </li>
        ))}
      </ul>
      {sales.length === 0 && <p className="muted center">No sales yet.</p>}
    </section>
  );
}
