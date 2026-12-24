import '@fontsource-variable/atkinson-hyperlegible-next/wght.css';
import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router';
import { AppShell } from './parts/AppShell.jsx';
import { Home } from './pages/Home.jsx';
import { Landing } from './pages/Landing.jsx';
import { NotFound } from './pages/NotFound.jsx';
import { Presentation } from './pages/Presentation.jsx';
import { Presentations } from './pages/Presentations.jsx';
import { SignIn } from './pages/SignIn.jsx';
import { Talk } from './pages/Talk.jsx';
import { Voice } from './pages/Voice.jsx';
import { Watch } from './pages/Watch.jsx';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        <Route index element={<Landing />} />
        <Route path="login" element={<SignIn key="login" />} />
        <Route path="register" element={<SignIn key="register" isNew />} />
        <Route element={<AppShell />}>
          <Route path="home" element={<Home />} />
          <Route path="presentations" element={<Presentations />} />
          <Route path="presentations/:id" element={<Presentation />} />
          <Route path="voice" element={<Voice />} />
        </Route>
        <Route path="presentations/:id/talk" element={<Talk />} />
        <Route path="watch/:token" element={<Watch />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
