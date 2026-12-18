import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@renderer/styles/tokens.css';
import { App } from '@renderer/App';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
