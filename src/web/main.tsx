/// <reference types="vite/client" />
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Board } from './Board.tsx';
import { randomId } from './identity.ts';
import { BOARD_ID } from '../shared/protocol.ts';
import './styles.css';

function Landing() {
  const start = () => location.assign(`/b/${randomId(12)}`);
  return (
    <main className="landing">
      <p className="eyebrow">A shared whiteboard</p>
      <h1>
        Draw together.
        <br />
        Lose nothing.
      </h1>
      <p className="lede">
        Sketch, drop sticky notes and see everyone's cursor live. If your Wi-Fi drops, keep drawing: your edits wait on your
        device and merge cleanly with everyone else's when you are back. No sign-up; the link is the invite.
      </p>
      <div className="cta">
        <button onClick={start}>New board</button>
        <a href="https://github.com/battlettt/scrawl">How it works</a>
      </div>
    </main>
  );
}

function App() {
  const m = location.pathname.match(/^\/b\/([^/]+)\/?$/);
  if (m && BOARD_ID.test(m[1])) return <Board board={m[1]} />;
  return <Landing />;
}

if ('serviceWorker' in navigator && !import.meta.env.DEV) {
  navigator.serviceWorker.register('/sw.js').catch(() => {
    /* offline reloads just won't work in this browser */
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
