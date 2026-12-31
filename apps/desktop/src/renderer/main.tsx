import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app';
import './style.css';

const root = document.getElementById('root');
if (!root) throw new Error('RENDER_ROOT_MISSING');
createRoot(root).render(<StrictMode><App /></StrictMode>);
