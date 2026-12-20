import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { AdminApp } from './admin/AdminApp';
import { PublicApp } from './public/PublicApp';

function Router() {
  const path = window.location.pathname;
  if (path === '/admin' || path.startsWith('/admin/')) return <AdminApp />;
  return <PublicApp />;
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Router />
  </React.StrictMode>
);
