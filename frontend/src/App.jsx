import { Suspense } from 'react';
import { Navigate, Outlet, Route, Routes } from 'react-router-dom';
import RequireAuth from './components/RequireAuth';
import RouteMeta from './components/RouteMeta';
import ChatPage from './features/chat/ChatPage';
import AppLayout from './layouts/AppLayout';
import NotFoundPage from './pages/NotFoundPage';
import IncomingCall from './features/ring/IncomingCall';
import { lazyWithReload as lazy } from './utils/lazyWithReload';

/*
  The chat (home) screen ships in the main bundle so first paint is fast.
  Everything else is its own chunk, fetched the first time it is visited.
  `lazy` here is lazyWithReload: a chunk removed by a newer deploy reloads
  the tab instead of blanking it.
*/
// Admin only; outside RequireAuth so it still works while the API is stopped
const AdminPage = lazy(() => import('./features/admin/AdminPage'));
const ArmoryPage = lazy(() => import('./pages/ArmoryPage'));
const CallScreen = lazy(() => import('./features/call/CallScreen'));
const FeedPage = lazy(() => import('./pages/FeedPage'));
const GoalsPage = lazy(() => import('./pages/GoalsPage'));
const LegalPage = lazy(() => import('./pages/LegalPage'));
const LibraryPage = lazy(() => import('./pages/LibraryPage'));
const LoginPage = lazy(() => import('./pages/LoginPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const SignupPage = lazy(() => import('./pages/SignupPage'));
const WarRoomPage = lazy(() => import('./pages/WarRoomPage'));
const UsagePage = lazy(() => import('./pages/UsagePage'));

// A blank frame while a chunk loads: chunks are small, so a spinner would only flash
const page = (element) => <Suspense fallback={<div className="route-loading" aria-busy="true" />}>{element}</Suspense>;

function RingLayer() {
  return (
    <>
      <Outlet />
      <IncomingCall />
    </>
  );
}

// Paths here match ROUTES in src/config/app.js
export default function App() {
  return (
    <>
      {/* Title, description, canonical and robots for the current route (src/config/seo.js) */}
      <RouteMeta />
      <Routes>
        <Route path="login" element={page(<LoginPage />)} />
        <Route path="signup" element={page(<SignupPage />)} />
        {/* Legal pages are public: they must be readable before signing up */}
        <Route path="legal/:page" element={page(<LegalPage />)} />
        <Route path="admin" element={page(<AdminPage />)} />

        <Route element={<RequireAuth />}>
          {/* B0SS calling the user: the incoming-call screen can appear on any signed-in page */}
          <Route element={<RingLayer />}>
          <Route element={<AppLayout />}>
            <Route index element={<ChatPage />} />
            <Route path="chat/:chatId" element={<ChatPage />} />
            <Route path="goals" element={page(<GoalsPage />)} />
            <Route path="feed" element={page(<FeedPage />)} />
            <Route path="armory" element={page(<ArmoryPage />)} />
            <Route path="library" element={page(<LibraryPage />)} />
            <Route path="war-room" element={page(<WarRoomPage />)} />
            {/* Old name of the War Room */}
            <Route path="spaces" element={<Navigate to="/war-room" replace />} />
            <Route path="usage" element={page(<UsagePage />)} />
            <Route path="settings" element={page(<SettingsPage />)} />
            <Route path="settings/:section" element={page(<SettingsPage />)} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>

          {/* The call screen is full-screen, so it sits outside the main layout */}
          <Route path="call" element={page(<CallScreen />)} />
          </Route>
        </Route>
      </Routes>
    </>
  );
}
