import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { MuseProvider } from './ui.jsx';
import './styles.css';

createRoot(document.getElementById('root')).render(<MuseProvider><App /></MuseProvider>);

const report=message=>window.muse?.call('diagnostics:report',{message:String(message).slice(0,8000)}).catch(()=>{});
window.addEventListener('error',event=>report(event.error?.stack||event.message));
window.addEventListener('unhandledrejection',event=>report(event.reason?.stack||event.reason));
