import { useParams } from 'react-router-dom';
import ExistingChat from './ExistingChat';
import NewChat from './NewChat';

// "/" is a fresh chat; "/chat/:chatId" is a saved one
export default function ChatPage() {
  const { chatId } = useParams();
  return chatId ? <ExistingChat key={chatId} chatId={chatId} /> : <NewChat />;
}
