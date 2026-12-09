import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.jsx';
import { startRuntime } from './runtime.js';
import './styles.css';

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

const root = createRoot(document.getElementById('root'));

startRuntime()
  .then((runtime) =>
    root.render(
      <StrictMode>
        <App runtime={runtime} />
      </StrictMode>,
    ),
  )
  .catch((err) => {
    root.render(
      <main className="fatal">
        <h1>Kade could not open its local database</h1>
        <p>{err.message}</p>
        <p>Private browsing modes can block storage. Open Kade in a normal window.</p>
      </main>,
    );
  });
