import { Route, Routes } from 'react-router-dom';
import RequireAuth from './components/RequireAuth';
import CallScreen from './features/call/CallScreen';
import ChatPage from './features/chat/ChatPage';
import AppLayout from './layouts/AppLayout';
import FeedPage from './pages/FeedPage';
import GoalsPage from './pages/GoalsPage';
import IdeasPage from './pages/IdeasPage';
import LibraryPage from './pages/LibraryPage';
import LoginPage from './pages/LoginPage';
import NotFoundPage from './pages/NotFoundPage';
import SettingsPage from './pages/SettingsPage';
import SpacesPage from './pages/SpacesPage';

// Paths here match ROUTES in src/config/app.js
export default function App() {
  return (
    <Routes>
      <Route path="login" element={<LoginPage />} />

      <Route element={<RequireAuth />}>
        <Route element={<AppLayout />}>
          <Route index element={<ChatPage />} />
          <Route path="chat/:chatId" element={<ChatPage />} />
          <Route path="goals" element={<GoalsPage />} />
          <Route path="feed" element={<FeedPage />} />
          <Route path="ideas" element={<IdeasPage />} />
          <Route path="library" element={<LibraryPage />} />
          <Route path="spaces" element={<SpacesPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>

        {/* The call screen is full-screen, so it sits outside the main layout */}
        <Route path="call" element={<CallScreen />} />
      </Route>
    </Routes>
  );
}
