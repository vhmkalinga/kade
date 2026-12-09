import { useMemo, useState } from 'react';
import { commands, listProducts } from '@kade/core';
import { money } from '../format.js';

export function SellView({ snap, run }) {
  const [query, setQuery] = useState('');
  const [cart, setCart] = useState({}); // productId -> qty
  const [last, setLast] = useState(null);

  const products = useMemo(() => listProducts(snap.state), [snap]);
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const q = query.trim().toLowerCase();
  const shown = q ? products.filter((p) => p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q)) : products;

  const lines = Object.entries(cart)
    .filter(([id, qty]) => qty > 0 && byId.has(id))
    .map(([id, qty]) => ({ product: byId.get(id), qty }));
  const total = lines.reduce((sum, l) => sum + l.qty * l.product.priceCents, 0);

  const add = (id, n = 1) => setCart((c) => ({ ...c, [id]: Math.max(0, (c[id] ?? 0) + n) }));

  async function charge() {
    const ops = await run(commands.recordSale, lines.map((l) => ({ productId: l.product.id, qty: l.qty })));
    if (ops) {
      setLast({ total, items: lines.reduce((n, l) => n + l.qty, 0) });
      setCart({});
      setQuery('');
    }
  }

  if (products.length === 0) {
    return (
      <section className="empty">
        <h2>No products yet</h2>
        <p>Add products on the Stock tab, or load a starter catalogue to try the app.</p>
        <button className="primary" onClick={() => run(commands.seedDemo)}>Load demo products</button>
      </section>
    );
  }

  return (
    <section className="sell">
      <input
        className="search"
        type="search"
        placeholder="Search name or SKU"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="grid">
        {shown.map((p) => {
          const inCart = cart[p.id] ?? 0;
          const left = p.stock - inCart;
          return (
            <button key={p.id} className={`tile ${inCart ? 'picked' : ''}`} onClick={() => add(p.id)}>
              <span className="name">{p.name}</span>
              <span className="price">{money(p.priceCents)}</span>
              <span className={`left ${left <= 0 ? 'out' : left < 5 ? 'low' : ''}`}>
                {left <= 0 ? 'none left' : `${left} ${p.unit} left`}
              </span>
              {inCart > 0 && <span className="qty">{inCart}</span>}
            </button>
          );
        })}
      </div>

      {last && lines.length === 0 && (
        <p className="banner ok">
          Sale saved: {last.items} items, {money(last.total)}. It syncs on its own when there is a connection.
        </p>
      )}

      {lines.length > 0 && (
        <div className="cart">
          <ul>
            {lines.map(({ product, qty }) => (
              <li key={product.id}>
                <span className="name">{product.name}</span>
                <span className="stepper">
                  <button onClick={() => add(product.id, -1)} aria-label={`One less ${product.name}`}>−</button>
                  <b>{qty}</b>
                  <button onClick={() => add(product.id, 1)} aria-label={`One more ${product.name}`}>+</button>
                </span>
                <span className="amount">{money(qty * product.priceCents)}</span>
              </li>
            ))}
          </ul>
          <div className="cart-actions">
            <button onClick={() => setCart({})}>Clear</button>
            <button className="primary" onClick={charge}>Charge {money(total)}</button>
          </div>
        </div>
      )}
    </section>
  );
}
