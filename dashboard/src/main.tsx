import { createRoot } from 'react-dom/client';
import ProjectShell from './ProjectShell';
import { DialogHost } from './Dialog';
import { installProjectFetch } from './project';
import { SERVICE_URL } from './terminal/client';
import './styles.css';

// Every request names the project shown in the side menu (see project.ts).
installProjectFetch(SERVICE_URL);

// A drag that starts inside a modal (e.g. selecting text) and ends on the backdrop fires a click
// on the backdrop. Ignore such clicks so the modal only closes when the press also began there.
let pressTarget: EventTarget | null = null;
document.addEventListener('mousedown', (e) => { pressTarget = e.target; }, true);
document.addEventListener('click', (e) => {
  const el = e.target as HTMLElement | null;
  if (el?.classList?.contains('overlay') || el?.classList?.contains('shot-overlay')) {
    if (pressTarget !== e.target) e.stopPropagation();
  }
}, true);

createRoot(document.getElementById('root')!).render(<><ProjectShell /><DialogHost /></>);
