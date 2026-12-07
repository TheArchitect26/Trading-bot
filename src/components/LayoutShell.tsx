import React, { useState } from 'react';
import {
  LayoutDashboard,
  Radar,
  Bookmark,
  FlaskConical,
  History,
  Terminal,
  Briefcase,
  BookOpen,
  BrainCircuit,
  ShieldCheck,
  Newspaper,
  Bell,
  Activity,
  Settings,
  PlugZap,
  Menu,
  X,
  Sun,
  Moon,
  OctagonAlert,
  WifiOff,
  Database,
  Compass,
  CheckSquare,
  Network,
  Lock,
} from 'lucide-react';
import { NAV_ITEMS, NavModuleId } from '../config/brand';
import { cn } from '../lib/format';
import { PWAInstallButton } from './PWAInstallButton';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

const ICON_MAP: Record<NavModuleId, React.ComponentType<{ className?: string }>> = {
  overview: LayoutDashboard,
  scanner: Radar,
  watchlists: Bookmark,
  strategies: FlaskConical,
  validation: CheckSquare,
  regime: Compass,
  backtesting: History,
  paper_trading: Terminal,
  portfolio: Briefcase,
  portfolio_risk: Network,
  trades: BookOpen,
  ai_analyst: BrainCircuit,
  risk: ShieldCheck,
  news: Newspaper,
  alerts: Bell,
  system: Activity,
  data_reliability: Database,
  settings: Settings,
  connections: PlugZap,
};

interface LayoutShellProps {
  appName: string;
  activeModule: NavModuleId;
  onSelectModule: (id: NavModuleId) => void;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  botStatus: string;
  killSwitchActive: boolean;
  dataMode: 'live_api' | 'demo_simulated';
  unreadAlerts: number;
  onKillSwitch: () => void;
  onLock?: () => void;
  children: React.ReactNode;
}

export const LayoutShell: React.FC<LayoutShellProps> = ({
  appName,
  activeModule,
  onSelectModule,
  theme,
  onToggleTheme,
  botStatus,
  killSwitchActive,
  dataMode,
  unreadAlerts,
  onKillSwitch,
  onLock,
  children,
}) => {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [confirmKill, setConfirmKill] = useState(false);
  const isOnline = useOnlineStatus();

  const currentNav = NAV_ITEMS.find((n) => n.id === activeModule) || NAV_ITEMS[0];
  const groups: Array<'Trading Desk' | 'Quant & Risk' | 'Intelligence' | 'System'> = [
    'Trading Desk',
    'Quant & Risk',
    'Intelligence',
    'System',
  ];

  const handleSelect = (id: NavModuleId) => {
    onSelectModule(id);
    setDrawerOpen(false);
  };

  const renderSidebarLinks = () => (
    <div className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
      {groups.map((grp) => (
        <div key={grp}>
          <div className="px-2.5 mb-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400 tracking-wide">
            {grp}
          </div>
          <div className="space-y-0.5">
            {NAV_ITEMS.filter((i) => i.group === grp).map((item) => {
              const Icon = ICON_MAP[item.id];
              const active = activeModule === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => handleSelect(item.id)}
                  className={cn(
                    'w-full flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-lg text-sm font-medium transition-colors min-h-[40px] whitespace-nowrap',
                    active
                      ? 'bg-sky-500/15 text-sky-600 dark:text-sky-400'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-white'
                  )}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.id === 'alerts' && unreadAlerts > 0 && (
                    <span className="text-[11px] font-mono text-amber-500">{unreadAlerts}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-[#090D16] text-slate-900 dark:text-slate-100 overflow-x-hidden">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:fixed lg:inset-y-0 border-r border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0C111D] z-30">
        <div className="h-14 flex items-center justify-between px-4 border-b border-slate-200 dark:border-slate-800/90 shrink-0">
          <button
            onClick={() => handleSelect('overview')}
            className="flex items-center gap-2.5 text-left whitespace-nowrap shrink-0"
          >
            <img src="/icon.svg" alt="" className="w-7 h-7 rounded-md shrink-0" />
            <span className="font-display text-base font-bold tracking-tight text-slate-900 dark:text-white">
              {appName}
            </span>
          </button>
        </div>
        {renderSidebarLinks()}
        <div className="p-3 border-t border-slate-200 dark:border-slate-800/90 text-xs text-slate-500 dark:text-slate-400 space-y-1">
          <div className="flex items-center justify-between">
            <span>Execution</span>
            <span className="font-mono text-slate-700 dark:text-slate-300">Paper Only</span>
          </div>
          <div className="flex items-center justify-between">
            <span>Market Feed</span>
            <span className="font-mono text-amber-500">
              {dataMode === 'live_api' ? 'Massive Live' : 'Demo Sim'}
            </span>
          </div>
        </div>
      </aside>

      {/* Mobile Slide-Over Drawer for All 15 Modules */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setDrawerOpen(false)}
          />
          <div className="relative w-72 max-w-[85vw] bg-white dark:bg-[#0C111D] border-r border-slate-200 dark:border-slate-800 flex flex-col h-full z-10">
            <div className="h-14 flex items-center justify-between px-4 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <img src="/icon.svg" alt="" className="w-6 h-6 rounded" />
                <span className="font-display font-bold text-slate-900 dark:text-white">{appName}</span>
              </div>
              <button
                onClick={() => setDrawerOpen(false)}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center text-slate-500"
                aria-label="Close navigation drawer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            {renderSidebarLinks()}
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col lg:pl-64 min-w-0">
        {/* Top Bar (Compact 52px on mobile to stay well within 15% sticky cap) */}
        <header className="sticky top-0 z-30 h-[52px] flex items-center justify-between gap-3 px-3 sm:px-6 border-b border-slate-200 dark:border-slate-800/90 bg-white/90 dark:bg-[#090D16]/90 backdrop-blur-md">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              onClick={() => setDrawerOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden min-h-[44px] min-w-[44px] -ml-2 flex items-center justify-center text-slate-600 dark:text-slate-300"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="font-display text-sm sm:text-base font-semibold text-slate-900 dark:text-white truncate">
              {currentNav.label}
            </h1>
            <span className="hidden md:inline text-xs text-slate-400">·</span>
            <span className="hidden md:inline text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
              {dataMode === 'live_api' ? 'Massive Live Data' : 'Demo Simulated Data'}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => handleSelect('paper_trading')}
              className="hidden sm:inline-flex items-center gap-1.5 text-xs font-mono px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <span className="text-slate-500 dark:text-slate-400">Bot:</span>
              <span
                className={cn(
                  'font-semibold',
                  killSwitchActive || botStatus === 'ERROR'
                    ? 'text-red-500'
                    : botStatus === 'STOPPED' || botStatus === 'PAUSED'
                    ? 'text-slate-500 dark:text-slate-300'
                    : 'text-emerald-500'
                )}
              >
                {killSwitchActive ? 'KILLED' : botStatus}
              </span>
            </button>

            <button
              onClick={() => setConfirmKill(true)}
              title="Emergency Kill Switch"
              className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-xs font-semibold text-red-500 hover:bg-red-500/20 transition-colors whitespace-nowrap min-h-[36px]"
            >
              <OctagonAlert className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Kill Switch</span>
            </button>

            <PWAInstallButton />

            <button
              onClick={onToggleTheme}
              aria-label="Toggle color theme"
              className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>

            {onLock && (
              <button
                onClick={onLock}
                title="Lock workstation"
                aria-label="Lock workstation"
                className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <Lock className="w-4 h-4" />
              </button>
            )}
          </div>
        </header>

        {/* Offline Banner */}
        {!isOnline && (
          <div className="bg-amber-500/15 border-b border-amber-500/30 px-4 py-2 text-xs text-amber-600 dark:text-amber-300 flex items-center gap-2">
            <WifiOff className="w-3.5 h-3.5 shrink-0" />
            <span>Offline Mode — Showing cached interface and previously loaded data. Live scans and paper executions resume when reconnected.</span>
          </div>
        )}

        {/* Active Page Content */}
        <main className="flex-1 px-3 sm:px-6 py-5 pb-20 lg:pb-8 max-w-[1440px] w-full mx-auto">
          {children}
        </main>
      </div>

      {/* Mobile Bottom Tab Bar (56px height, 5 thumb-zone items) */}
      <nav className="lg:hidden fixed bottom-0 left-0 right-0 z-40 h-14 bg-white/95 dark:bg-[#0C111D]/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 grid grid-cols-5">
        {(
          [
            { id: 'overview', label: 'Overview' },
            { id: 'scanner', label: 'Scanner' },
            { id: 'paper_trading', label: 'Bot/Paper' },
            { id: 'portfolio', label: 'Portfolio' },
          ] as Array<{ id: NavModuleId; label: string }>
        ).map((tab) => {
          const Icon = ICON_MAP[tab.id];
          const active = activeModule === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => handleSelect(tab.id)}
              className={cn(
                'flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium',
                active ? 'text-sky-500' : 'text-slate-500 dark:text-slate-400'
              )}
            >
              <Icon className="w-5 h-5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
        <button
          onClick={() => setDrawerOpen(true)}
          className="flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium text-slate-500 dark:text-slate-400"
        >
          <Menu className="w-5 h-5" />
          <span>Modules</span>
        </button>
      </nav>

      {/* Emergency Kill Switch Confirmation Modal */}
      {confirmKill && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-xl border border-red-500/40 bg-white dark:bg-[#0F1623] p-5 shadow-2xl">
            <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <OctagonAlert className="w-5 h-5 text-red-500" />
              Activate Emergency Kill Switch?
            </h3>
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              This will immediately halt the automated trading bot, cancel all pending paper orders, and lock autonomous entries until manually restarted.
            </p>
            <div className="mt-5 flex items-center justify-end gap-2.5">
              <button
                onClick={() => setConfirmKill(false)}
                className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300 min-h-[40px]"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  setConfirmKill(false);
                  onKillSwitch();
                }}
                className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-xs font-semibold text-white min-h-[40px]"
              >
                Confirm Emergency Halt
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
