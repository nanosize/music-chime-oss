import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { SpeakerView } from './components/speaker/SpeakerView';
import { SPEAKER_PAGE_PATHS } from './lib/sync/protocol';
import './styles.css';
import './components/interval.css';

const root = document.getElementById('root');
if (!root) throw new Error('Application root was not found');

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register(import.meta.env.BASE_URL + 'sw.js', { updateViaCache: 'none' }).catch(error => {
    console.warn('オフライン用の保存に失敗しました', error);
  });
}

createRoot(root).render(
  <StrictMode>
    {import.meta.env.MODE === "server" && SPEAKER_PAGE_PATHS.includes(window.location.pathname) ? <SpeakerView /> : <App />}
  </StrictMode>,
);
