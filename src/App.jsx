import { Route, Routes } from 'react-router-dom';
import AppLayout from './layouts/AppLayout';
import ChatPage from './features/chat/ChatPage';
import CallScreen from './features/call/CallScreen';
import GoalsPage from './pages/GoalsPage';
import FeedPage from './pages/FeedPage';
import IdeasPage from './pages/IdeasPage';
import LibraryPage from './pages/LibraryPage';
import SpacesPage from './pages/SpacesPage';
import SettingsPage from './pages/SettingsPage';
import NotFoundPage from './pages/NotFoundPage';

export default function App() {
  return (
    <Routes>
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
    </Routes>
  );
}
