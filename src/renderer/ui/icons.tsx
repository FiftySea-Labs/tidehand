import type { IconFunction } from 'reicon/createIcon';
import AlertCircle from 'reicon/icons/AlertCircle';
import ArrowLeft from 'reicon/icons/ArrowLeft';
import ArrowSwapHorizontal from 'reicon/icons/ArrowSwapHorizontal';
import ArrowUp from 'reicon/icons/ArrowUp';
import ArrowUpRight from 'reicon/icons/ArrowUpRight';
import Bell from 'reicon/icons/Bell';
import Calendar from 'reicon/icons/Calendar';
import ChartBar from 'reicon/icons/ChartBar';
import ChatRound from 'reicon/icons/ChatRound';
import Check from 'reicon/icons/Check';
import Checklist from 'reicon/icons/Checklist';
import ChevronDown from 'reicon/icons/ChevronDown';
import ChevronRight from 'reicon/icons/ChevronRight';
import ChevronUp from 'reicon/icons/ChevronUp';
import Clock from 'reicon/icons/Clock';
import Cloud from 'reicon/icons/Cloud';
import Compass from 'reicon/icons/Compass';
import Copy from 'reicon/icons/Copy';
import Cpu from 'reicon/icons/Cpu';
import Database from 'reicon/icons/Database';
import Devices from 'reicon/icons/Devices';
import Download from 'reicon/icons/Download';
import Edit from 'reicon/icons/Edit';
import Expand from 'reicon/icons/Expand';
import Eye from 'reicon/icons/Eye';
import EyeOff from 'reicon/icons/EyeOff';
import Feather from 'reicon/icons/Feather';
import FileDownload from 'reicon/icons/FileDownload';
import FilePdf from 'reicon/icons/FilePdf';
import FileText from 'reicon/icons/FileText';
import Film from 'reicon/icons/Film';
import FolderOpen from 'reicon/icons/FolderOpen';
import Globe from 'reicon/icons/Globe';
import Grid4 from 'reicon/icons/Grid4';
import HelpCircle from 'reicon/icons/HelpCircle';
import History from 'reicon/icons/History';
import Home from 'reicon/icons/Home';
import Image from 'reicon/icons/Image';
import Inbox from 'reicon/icons/Inbox';
import Key from 'reicon/icons/Key';
import Keyboard from 'reicon/icons/Keyboard';
import Layers from 'reicon/icons/Layers';
import Layout from 'reicon/icons/Layout';
import Library from 'reicon/icons/Library';
import Link from 'reicon/icons/Link';
import List from 'reicon/icons/List';
import Menu from 'reicon/icons/Menu';
import Microphone from 'reicon/icons/Microphone';
import Monitor from 'reicon/icons/Monitor';
import Moon from 'reicon/icons/Moon';
import MoreH from 'reicon/icons/MoreH';
import Palette from 'reicon/icons/Palette';
import Paperclip from 'reicon/icons/Paperclip';
import Play from 'reicon/icons/Play';
import Plug from 'reicon/icons/Plug';
import Plus from 'reicon/icons/Plus';
import Refresh from 'reicon/icons/Refresh';
import Search from 'reicon/icons/Search';
import Settings from 'reicon/icons/Settings';
import Shield from 'reicon/icons/Shield';
import SidebarLeft from 'reicon/icons/SidebarLeft';
import SidebarRight from 'reicon/icons/SidebarRight';
import Sliders from 'reicon/icons/Sliders';
import Sparkles from 'reicon/icons/Sparkles';
import Star from 'reicon/icons/Star';
import Sun from 'reicon/icons/Sun';
import TerminalSquare from 'reicon/icons/TerminalSquare';
import Thumbtack from 'reicon/icons/Thumbtack';
import Trash from 'reicon/icons/Trash';
import Upload from 'reicon/icons/Upload';
import User from 'reicon/icons/User';
import X from 'reicon/icons/X';

export const icons = {
  alertCircle: AlertCircle,
  back: ArrowLeft,
  send: ArrowUp,
  arrowUpRight: ArrowUpRight,
  bell: Bell,
  calendar: Calendar,
  chart: ChartBar,
  chat: ChatRound,
  check: Check,
  checklist: Checklist,
  down: ChevronDown,
  next: ChevronRight,
  up: ChevronUp,
  clock: Clock,
  cloud: Cloud,
  compass: Compass,
  copy: Copy,
  cpu: Cpu,
  database: Database,
  devices: Devices,
  download: Download,
  edit: Edit,
  expand: Expand,
  eye: Eye,
  eyeOff: EyeOff,
  feather: Feather,
  file: FileText,
  fileDownload: FileDownload,
  filePdf: FilePdf,
  film: Film,
  folder: FolderOpen,
  globe: Globe,
  grid: Grid4,
  help: HelpCircle,
  history: History,
  home: Home,
  image: Image,
  inbox: Inbox,
  key: Key,
  keyboard: Keyboard,
  layers: Layers,
  split: Layout,
  library: Library,
  link: Link,
  list: List,
  menu: Menu,
  mic: Microphone,
  monitor: Monitor,
  moon: Moon,
  more: MoreH,
  palette: Palette,
  attachment: Paperclip,
  pin: Thumbtack,
  play: Play,
  plug: Plug,
  plus: Plus,
  refresh: Refresh,
  search: Search,
  settings: Settings,
  shield: Shield,
  sidebarLeft: SidebarLeft,
  sidebarRight: SidebarRight,
  sliders: Sliders,
  sparkles: Sparkles,
  star: Star,
  sun: Sun,
  swap: ArrowSwapHorizontal,
  terminal: TerminalSquare,
  trash: Trash,
  upload: Upload,
  user: User,
  close: X,
} satisfies Record<string, IconFunction>;

export type IconName = keyof typeof icons;

const iconSvgCache = new Map<string, string>();

function getIconSvg(name: IconName, filled = false): string {
  const key = filled ? `${name}:F` : `${name}:O`;
  let cached = iconSvgCache.get(key);
  if (cached === undefined) {
    cached = icons[name].toSvg({
      size: 18,
      weight: filled ? 'Filled' : 'Outline',
      strokeWidth: 1.5,
      attrs: { focusable: 'false' },
    });
    iconSvgCache.set(key, cached);
  }
  return cached;
}

export function Icon(props: { name: IconName; filled?: boolean }) {
  return <span class="icon" aria-hidden="true" innerHTML={getIconSvg(props.name, props.filled)} />;
}

export function TideMark() {
  return (
    <span class="tide-mark" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}
