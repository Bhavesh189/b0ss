import { Link } from 'react-router-dom';
import Icon from '../../components/Icon';
import './ChatHeader.css';

export default function ChatHeader({ title }) {
  return (
    <header className="chat-header">
      <h2 className="chat-header__title">{title}</h2>
      <Link to="/call" className="chat-header__call">
        <Icon name="phone" size={17} />
        <span>Call</span>
      </Link>
    </header>
  );
}
