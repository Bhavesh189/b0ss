/*
  App icons, backed by lucide-react. Components use short app-level names
  (<Icon name="armory" />) so the icon library can change in one place.
  Add a new icon by mapping a name to a lucide component below.
*/
import {
  AlertCircle,
  ChevronDown,
  PanelRightClose,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  AudioLines,
  BarChart3,
  BookOpen,
  CalendarClock,
  ChevronsLeft,
  Bell,
  Bug,
  Clock,
  Play,
  Star,
  Check,
  ChevronLeft,
  ChevronRight,
  Command,
  Copy,
  CreditCard,
  Crosshair,
  Database,
  Download,
  ExternalLink,
  FileText,
  Folder,
  FolderOpen,
  Goal,
  Globe,
  HelpCircle,
  History,
  House,
  Inbox,
  KeyRound,
  Keyboard,
  Link2,
  Lock,
  LogOut,
  Menu,
  MessageSquare,
  MessageSquareWarning,
  Mic,
  MicOff,
  Monitor,
  Moon,
  MoreHorizontal,
  Newspaper,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Pencil,
  Phone,
  Plug,
  Plus,
  Radar,
  RefreshCw,
  Scale,
  Search,
  Send,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  SmilePlus,
  Square,
  Sun,
  Target,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Upload,
  User,
  Volume2,
  Wallet,
  WifiOff,
  X,
  Pause,
} from 'lucide-react';

/*
  Two hand-drawn icons (lucide has nothing that animates the way we want).
  Same 24x24 grid, round caps and stroke as lucide, so they sit in line.
  Each moving part is its own <g> with a class, so navIconMotion.css can
  animate them independently.

  CrossedSwords  Armory: two blades crossed in an X. On hover each sword
                 slashes in from its own side and they meet in the middle.
  WarRoomRadar   War Room: a radar scope (the hunt's map of targets) with a
                 sweep arm and two blips; on hover the arm sweeps a full turn
                 and the blips light up as it passes.
*/
function makeSvg(children, name) {
  function DrawnIcon({ className = '', size = 24, strokeWidth = 2, ...rest }) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={`b0ss-icon b0ss-icon--${name} ${className}`}
        {...rest}
      >
        {children}
      </svg>
    );
  }
  DrawnIcon.displayName = name;
  return DrawnIcon;
}

const CrossedSwords = makeSvg(
  <>
    {/* blade from bottom-left to top-right, hilt bottom-left */}
    <g className="sword sword--a">
      <path d="M20 4 9.5 14.5" />
      <path d="M20 4v3.2L10.8 16" />
      <path d="M6.5 13.5l4 4" />
      <path d="M8.5 15.5 4 20" />
    </g>
    {/* blade from bottom-right to top-left, hilt bottom-right */}
    <g className="sword sword--b">
      <path d="M4 4l10.5 10.5" />
      <path d="M4 4v3.2l9.2 8.8" />
      <path d="M17.5 13.5l-4 4" />
      <path d="M15.5 15.5 20 20" />
    </g>
  </>,
  'swords',
);

const WarRoomRadar = makeSvg(
  <>
    <circle className="radar__ring" cx="12" cy="12" r="9" />
    <g className="radar__arm">
      {/* the sweep: a faint wedge trailing the arm */}
      <path d="M12 12 18.36 5.64A9 9 0 0 1 21 12Z" fill="currentColor" fillOpacity="0.28" stroke="none" />
      <path d="M12 12 18.4 5.6" />
    </g>
    <circle cx="12" cy="12" r="1" fill="currentColor" stroke="none" />
    <circle className="radar__blip radar__blip--a" cx="15.6" cy="15" r="1.1" fill="currentColor" stroke="none" />
    <circle className="radar__blip radar__blip--b" cx="7.6" cy="9" r="1.1" fill="currentColor" stroke="none" />
  </>,
  'radar',
);

const ICONS = {
  alert: AlertCircle,
  armory: CrossedSwords,
  calendarClock: CalendarClock,
  chevronsLeft: ChevronsLeft,
  arrowDown: ArrowDown,
  arrowRight: ArrowRight,
  arrowUp: ArrowUp,
  bell: Bell,
  bug: Bug,
  chat: MessageSquare,
  check: Check,
  chevronLeft: ChevronLeft,
  chevronRight: ChevronRight,
  clock: Clock,
  close: X,
  chevronDown: ChevronDown,
  hidePanel: PanelRightClose,
  command: Command,
  connectors: Plug,
  copy: Copy,
  chart: BarChart3,
  card: CreditCard,
  data: Database,
  download: Download,
  edit: Pencil,
  external: ExternalLink,
  feed: Newspaper,
  file: FileText,
  folder: Folder,
  globe: Globe,
  goal: Goal,
  help: HelpCircle,
  home: House,
  history: History,
  inbox: Inbox,
  issue: MessageSquareWarning,
  key: KeyRound,
  keyboard: Keyboard,
  legal: Scale,
  library: FolderOpen,
  link: Link2,
  lock: Lock,
  admin: ShieldCheck,
  logout: LogOut,
  menu: Menu,
  mic: Mic,
  micOff: MicOff,
  monitor: Monitor,
  moon: Moon,
  more: MoreHorizontal,
  palette: Palette,
  panelClose: PanelLeftClose,
  panelOpen: PanelLeftOpen,
  paperclip: Paperclip,
  permissions: SlidersHorizontal,
  phone: Phone,
  play: Play,
  plus: Plus,
  radar: Radar,
  readme: BookOpen,
  refresh: RefreshCw,
  scope: Crosshair,
  search: Search,
  send: ArrowUp,
  sendPlane: Send,
  settings: Settings,
  sparkle: Sparkles,
  smile: SmilePlus,
  warRoom: WarRoomRadar,
  pause: Pause,
  speaker: Volume2,
  star: Star,
  stop: Square,
  sun: Sun,
  thumbsDown: ThumbsDown,
  thumbsUp: ThumbsUp,
  trash: Trash2,
  upload: Upload,
  user: User,
  voice: AudioLines,
  wallet: Wallet,
  wifiOff: WifiOff,
};

export default function Icon({ name, size = 20, strokeWidth = 1.75, className = '', title }) {
  const Component = ICONS[name] ?? Sparkles;
  return (
    <Component
      className={className}
      size={size}
      strokeWidth={strokeWidth}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      role={title ? 'img' : undefined}
      focusable="false"
    />
  );
}
