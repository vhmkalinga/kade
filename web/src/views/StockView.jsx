import { useMemo, useState } from 'react';
import { commands, listProducts, parseStamp } from '@kade/core';
import { deviceLabel, money, parseMoney, time } from '../format.js';

const FIELD_LABELS = { name: 'Name', sku: 'SKU', priceCents: 'Price', unit: 'Unit', deleted: 'Deleted' };
const show = (field, v) => (field === 'priceCents' ? money(v) : field === 'deleted' ? (v ? 'yes' : 'no') : v);

export function StockView({ snap, run, issues }) {
  const [openId, setOpenId] = useState(null);
  const [adding, setAdding] = useState(false);
  const products = useMemo(() => listProducts(snap.state), [snap]);

  return (
    <section className="stock">
      {issues.length > 0 && (
        <div className="issues">
          <h2>Needs a look</h2>
          {issues.map((i, n) => (
            <Issue key={n} issue={i} run={run} open={() => setOpenId(i.product.id)} />
          ))}
        </div>
      )}

      <div className="row-head">
        <h2>Products</h2>
        <button className="primary" onClick={() => setAdding((a) => !a)}>{adding ? 'Cancel' : 'Add product'}</button>
      </div>
      {adding && <ProductForm onSubmit={async (v) => (await run(commands.createProduct, v)) && setAdding(false)} />}

      <ul className="list">
        {products.map((p) => (
          <li key={p.id} className={openId === p.id ? 'open' : ''}>
            <button className="list-row" onClick={() => setOpenId(openId === p.id ? null : p.id)}>
              <span className="name">
                {p.name}
                {p.conflicts.length > 0 && <span className="tag warn">conflict</span>}
              </span>
              <span className="muted">{money(p.priceCents)}</span>
              <span className={`stock-n ${p.stock < 0 ? 'neg' : p.stock < 5 ? 'low' : ''}`}>
                {p.stock} {p.unit}
              </span>
            </button>
            {openId === p.id && <ProductDetail product={p} snap={snap} run={run} />}
          </li>
        ))}
      </ul>
      {products.length === 0 && !adding && <p className="muted center">No products yet.</p>}
    </section>
  );
}

function Issue({ issue, run, open }) {
  const { product } = issue;
  if (issue.kind === 'negative-stock') {
    return (
      <div className="issue">
        <p>
          <b>{product.name}</b> shows {issue.stock} {product.unit}. More were sold across devices than were in stock, so
          the stock book is off. Count the shelf to fix it.
        </p>
        <button onClick={open}>Count now</button>
      </div>
    );
  }
  return (
    <div className="issue">
      <p>
        <b>{product.name}</b>: {FIELD_LABELS[issue.field].toLowerCase()} was changed on two devices while they were apart.
        Kept <b>{show(issue.field, issue.kept.value)}</b> (device {deviceLabel(issue.kept.node)}).
      </p>
      <div className="choices">
        <button onClick={() => run(commands.resolveConflict, product.id, issue.field, issue.kept.value)}>
          Keep {show(issue.field, issue.kept.value)}
        </button>
        {issue.lost.map((l) => (
          <button key={l.stamp} onClick={() => run(commands.resolveConflict, product.id, issue.field, l.value)}>
            Use {show(issue.field, l.value)} ({deviceLabel(l.node)})
          </button>
        ))}
      </div>
    </div>
  );
}

function ProductForm({ initial, onSubmit, submitLabel = 'Save' }) {
  const [v, setV] = useState({
    name: initial?.name ?? '',
    sku: initial?.sku ?? '',
    price: initial ? (initial.priceCents / 100).toFixed(2) : '',
    unit: initial?.unit ?? 'pcs',
    stock: '',
  });
  const [err, setErr] = useState(null);
  const set = (k) => (e) => setV({ ...v, [k]: e.target.value });

  function submit(e) {
    e.preventDefault();
    const priceCents = parseMoney(v.price);
    if (!v.name.trim()) return setErr('Name is required');
    if (priceCents === null) return setErr('Price must be an amount like 125.50');
    const stock = v.stock === '' ? 0 : Number(v.stock);
    if (!Number.isInteger(stock) || stock < 0) return setErr('Opening stock must be a whole number');
    setErr(null);
    onSubmit(initial ? { name: v.name, sku: v.sku, priceCents, unit: v.unit } : { name: v.name, sku: v.sku, priceCents, unit: v.unit, initialStock: stock });
  }

  return (
    <form className="form" onSubmit={submit}>
      <label>Name<input value={v.name} onChange={set('name')} required maxLength={120} /></label>
      <label>SKU<input value={v.sku} onChange={set('sku')} maxLength={64} /></label>
      <label>Price (Rs)<input value={v.price} onChange={set('price')} inputMode="decimal" required /></label>
      <label>Unit<input value={v.unit} onChange={set('unit')} maxLength={16} /></label>
      {!initial && <label>Opening stock<input value={v.stock} onChange={set('stock')} inputMode="numeric" /></label>}
      {err && <p className="field-error">{err}</p>}
      <button className="primary" type="submit">{submitLabel}</button>
    </form>
  );
}

function ProductDetail({ product: p, snap, run }) {
  const [mode, setMode] = useState(null);
  const [n, setN] = useState('');
  const movements = [...(snap.state.movements.get(p.id) ?? [])].sort((a, b) => (a.id < b.id ? 1 : -1)).slice(0, 8);

  async function stockAction(e) {
    e.preventDefault();
    const value = Number(n);
    if (!Number.isInteger(value) || value < 0) return;
    const ok =
      mode === 'count'
        ? await run(commands.countStock, p.id, value)
        : await run(commands.adjustStock, p.id, mode === 'restock' ? value : -value, mode);
    if (ok) {
      setMode(null);
      setN('');
    }
  }

  return (
    <div className="detail">
      <div className="actions">
        <button onClick={() => setMode('restock')}>Restock</button>
        <button onClick={() => setMode('count')}>Count</button>
        <button onClick={() => setMode('damage')}>Write off</button>
        <button onClick={() => setMode('edit')}>Edit</button>
        <button className="danger" onClick={() => confirm(`Remove ${p.name} from the catalogue?`) && run(commands.deleteProduct, p.id)}>
          Remove
        </button>
      </div>

      {mode && mode !== 'edit' && (
        <form className="inline" onSubmit={stockAction}>
          <label>
            {mode === 'restock' ? 'Received' : mode === 'count' ? 'Counted on shelf' : 'Damaged or expired'}
            <input autoFocus value={n} onChange={(e) => setN(e.target.value)} inputMode="numeric" />
          </label>
          <button className="primary" type="submit">Save</button>
          {mode === 'count' && (
            <p className="hint">
              Saved as the difference from {p.stock}, so sales made on other devices while you counted still count.
            </p>
          )}
        </form>
      )}
      {mode === 'edit' && (
        <ProductForm
          initial={p}
          onSubmit={async (patch) => (await run(commands.updateProduct, p.id, patch)) && setMode(null)}
        />
      )}

      {movements.length > 0 && (
        <table className="moves">
          <tbody>
            {movements.map((m) => {
              const t = parseStamp(m.id);
              return (
                <tr key={m.id}>
                  <td>{time(t.wall)}</td>
                  <td>{m.reason}</td>
                  <td className={m.delta < 0 ? 'neg' : 'pos'}>{m.delta > 0 ? `+${m.delta}` : m.delta}</td>
                  <td className="muted">{deviceLabel(t.node)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
