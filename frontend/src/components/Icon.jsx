/*
  App icons, backed by lucide-react. Components use short app-level names
  (<Icon name="armory" />) so the icon library can change in one place.
  Add a new icon by mapping a name to a lucide component below.
*/
import {
  AlertCircle,
  TextSelect,
  FileCode2,
  BookmarkPlus,
  ChevronDown,
  ChevronsRight,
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
  Reply,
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
  VolumeX,
  Headphones,
  PhoneIncoming,
  PhoneOff,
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
  WarRoomRadar   War Room: an attack chain, two findings linked into the
                 target they reach (what the War Room graph shows). On hover
                 the links draw in one after the other, each finding pops and
                 the target locks on.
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
    {/* An attack chain: two findings linked into the target they reach */}
    <path className="chain__link chain__link--a" d="M6.2 16.6 9.9 10.4" pathLength="1" />
    <path className="chain__link chain__link--b" d="M13.8 8.9 15.6 13" pathLength="1" />
    <circle className="chain__node chain__node--a" cx="5" cy="18.6" r="2.1" />
    <circle className="chain__node chain__node--b" cx="11.9" cy="7.4" r="2.1" />
    <circle className="chain__target" cx="17.2" cy="16.4" r="3.6" />
    <circle className="chain__core" cx="17.2" cy="16.4" r="1" fill="currentColor" stroke="none" />
  </>,
  'warroom',
);

const ICONS = Object.assign(Object.create(null), {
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
  hidePanel: ChevronsRight, // plain "tuck it away to the right", not the sidebar-close glyph
  command: Command,
  connectors: Plug,
  copy: Copy,
  copyMarkdown: FileCode2,
  selectText: TextSelect,
  saveToLibrary: BookmarkPlus,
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
  reply: Reply,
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
  speakerOff: VolumeX,
  audioOutput: Headphones,
  phoneIncoming: PhoneIncoming,
  phoneOff: PhoneOff,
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
});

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
