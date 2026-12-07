import { useCallback, useEffect, useState } from 'react';
import { BRAND_CONFIG, NavModuleId } from './config/brand';
import {
  apiFetch,
  clearAuthToken,
  clearOfflineCache,
  setAuthToken,
  setUnauthorizedHandler,
} from './lib/api';
import { AuthGate, AuthStatusPayload } from './components/AuthGate';
import { LayoutShell } from './components/LayoutShell';
import { AssetDetailModal } from './components/AssetDetailModal';
import { OverviewPage } from './pages/OverviewPage';
import { ScannerPage } from './pages/ScannerPage';
import { WatchlistsPage } from './pages/WatchlistsPage';
import { StrategyLabPage } from './pages/StrategyLabPage';
import { ValidationCenterPage } from './pages/ValidationCenterPage';
import { RegimeIntelligencePage } from './pages/RegimeIntelligencePage';
import { BacktestingPage } from './pages/BacktestingPage';
import { PaperTradingPage } from './pages/PaperTradingPage';
import { PortfolioPage } from './pages/PortfolioPage';
import { PortfolioRiskPage } from './pages/PortfolioRiskPage';
import { TradeHistoryPage } from './pages/TradeHistoryPage';
import { AIAnalystPage } from './pages/AIAnalystPage';
import { RiskManagementPage } from './pages/RiskManagementPage';
import { MarketNewsPage } from './pages/MarketNewsPage';
import { AlertsPage } from './pages/AlertsPage';
import { SystemMonitorPage } from './pages/SystemMonitorPage';
import { DataReliabilityPage } from './pages/DataReliabilityPage';
import { SettingsPage } from './pages/SettingsPage';
import { ConnectionsPage } from './pages/ConnectionsPage';

export default function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatusPayload | null>(null);
  const [authenticated, setAuthenticated] = useState(false);
  const [authChecking, setAuthChecking] = useState(true);

  const [activeModule, setActiveModule] = useState<NavModuleId>('overview');
  const [appName, setAppName] = useState(BRAND_CONFIG.defaultName);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [botStatus, setBotStatus] = useState('STOPPED');
  const [killSwitchActive, setKillSwitchActive] = useState(false);
  const [dataMode, setDataMode] = useState<'live_api' | 'demo_simulated'>('demo_simulated');
  const [unreadAlerts, setUnreadAlerts] = useState(0);
  const [liveRefreshTick, setLiveRefreshTick] = useState(0);

  const [detailSymbol, setDetailSymbol] = useState<string | null>(null);
  const [backtestStrategyId, setBacktestStrategyId] = useState<string | undefined>(undefined);
  const [prefillOrder, setPrefillOrder] = useState<{
    symbol: string;
    price: number;
    stopLoss?: number | null;
    takeProfit?: number | null;
  } | null>(null);
  const [toast, setToast] = useState<{ title: string; message: string } | null>(null);

  // Sync theme with <html>
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') root.classList.add('dark');
    else root.classList.remove('dark');
  }, [theme]);

  const checkAuthStatus = useCallback(async () => {
    try {
      const res = await apiFetch<AuthStatusPayload>('/api/auth/status', { skipAuthCallback: true });
      setAuthStatus(res);
      if (!res.authenticated) {
        setAuthenticated(false);
      }
    } catch {
      setAuthStatus({
        configured: true,
        source: 'claimed',
        requiresSetup: false,
        minPasscodeLength: 10,
        sessionTtlHours: 12,
        authenticated: false,
      });
      setAuthenticated(false);
    } finally {
      setAuthChecking(false);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthenticated(false);
      checkAuthStatus();
    });
    checkAuthStatus();
    return () => setUnauthorizedHandler(null);
  }, [checkAuthStatus]);

  // Initial settings & unread notification count (only once authenticated)
  const syncMeta = useCallback(async () => {
    if (!authenticated) return;
    try {
      const [setRes, alRes, ovRes] = await Promise.all([
        apiFetch('/api/settings'),
        apiFetch('/api/alerts'),
        apiFetch('/api/overview'),
      ]);
      const gen = setRes.settings?.general;
      if (gen?.appName) setAppName(gen.appName);
      if (gen?.theme === 'light' || gen?.theme === 'dark') setTheme(gen.theme);

      const unread = (alRes.notifications || []).filter((n: any) => !n.is_read).length;
      setUnreadAlerts(unread);

      if (ovRes?.botStatus) {
        setBotStatus(ovRes.botStatus.status);
        setKillSwitchActive(Boolean(ovRes.botStatus.killSwitchActive));
      }
      if (ovRes?.dataMode) setDataMode(ovRes.dataMode);
    } catch {
      // Offline cache or auth lock will handle
    }
  }, [authenticated]);

  useEffect(() => {
    if (authenticated) {
      syncMeta();
    }
  }, [authenticated, syncMeta]);

  // Authenticated real-time WebSocket using short-lived single-use upgrade tickets
  useEffect(() => {
    if (!authenticated) return;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const connect = async () => {
      if (closed) return;
      try {
        const { ticket } = await apiFetch<{ ticket: string }>('/api/auth/ws-ticket', {
          method: 'POST',
        });
        if (closed || !ticket) return;
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${proto}//${window.location.host}/ws?ticket=${encodeURIComponent(ticket)}`);
        ws.onmessage = (evt) => {
          try {
            const msg = JSON.parse(evt.data);
            if (msg.event === 'init' || msg.event === 'bot:state') {
              const b = msg.event === 'init' ? msg.payload.bot : msg.payload;
              if (b) {
                setBotStatus(b.status);
                setKillSwitchActive(Boolean(b.killSwitchActive));
              }
              if (msg.payload?.marketData?.mode) {
                setDataMode(msg.payload.marketData.mode);
              }
              setLiveRefreshTick((t) => t + 1);
            } else if (msg.event === 'market:update' || msg.event === 'training:update' || msg.event === 'brain:update') {
              setLiveRefreshTick((t) => t + 1);
            } else if (msg.event === 'notification:new') {
              setUnreadAlerts((c) => c + 1);
              setToast({ title: msg.payload.title, message: msg.payload.message });
              setTimeout(() => setToast(null), 5000);
            }
          } catch {
            // Ignore malformed frame
          }
        };
        ws.onclose = () => {
          if (!closed) {
            reconnectTimer = setTimeout(connect, 4000);
          }
        };
      } catch {
        if (!closed) {
          reconnectTimer = setTimeout(connect, 5000);
        }
      }
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) ws.close();
    };
  }, [authenticated]);

  const handleAuthenticated = (token: string, nextStatus?: AuthStatusPayload) => {
    setAuthToken(token);
    if (nextStatus) {
      setAuthStatus({ ...nextStatus, authenticated: true });
    } else if (authStatus) {
      setAuthStatus({ ...authStatus, configured: true, requiresSetup: false, authenticated: true });
    }
    setAuthenticated(true);
  };

  const handleLock = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST', skipAuthCallback: true });
    } catch {
      // Clear local session even if offline
    }
    clearAuthToken();
    clearOfflineCache();
    setAuthenticated(false);
    setDetailSymbol(null);
    checkAuthStatus();
  };

  const handleToggleTheme = async () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try {
      await apiFetch('/api/settings/general', {
        method: 'PUT',
        body: JSON.stringify({ theme: next }),
      });
    } catch {
      // Ignore if offline
    }
  };

  const handleKillSwitch = async () => {
    const res = await apiFetch('/api/bot/kill-switch', { method: 'POST' });
    setBotStatus(res.status);
    setKillSwitchActive(Boolean(res.killSwitchActive));
    setLiveRefreshTick((t) => t + 1);
  };

  if (authChecking || !authStatus) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#090D16] text-slate-600 dark:text-slate-300 text-sm">
        Checking workstation security…
      </div>
    );
  }

  if (!authenticated) {
    return (
      <AuthGate
        appName={appName}
        status={authStatus}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  return (
    <LayoutShell
      appName={appName}
      activeModule={activeModule}
      onSelectModule={setActiveModule}
      theme={theme}
      onToggleTheme={handleToggleTheme}
      botStatus={botStatus}
      killSwitchActive={killSwitchActive}
      dataMode={dataMode}
      unreadAlerts={unreadAlerts}
      onKillSwitch={handleKillSwitch}
      onLock={handleLock}
    >
      {activeModule === 'overview' && (
        <OverviewPage
          onOpenAsset={(sym) => setDetailSymbol(sym)}
          onNavigate={setActiveModule}
          liveRefreshTick={liveRefreshTick}
        />
      )}
      {activeModule === 'scanner' && (
        <ScannerPage onOpenAsset={(sym) => setDetailSymbol(sym)} />
      )}
      {activeModule === 'watchlists' && (
        <WatchlistsPage onOpenAsset={(sym) => setDetailSymbol(sym)} />
      )}
      {activeModule === 'strategies' && (
        <StrategyLabPage
          onRunBacktestForStrategy={(sid) => {
            setBacktestStrategyId(sid);
            setActiveModule('backtesting');
          }}
          onValidateStrategy={(sid) => {
            setBacktestStrategyId(sid);
            setActiveModule('validation');
          }}
        />
      )}
      {activeModule === 'validation' && <ValidationCenterPage initialStrategyId={backtestStrategyId} />}
      {activeModule === 'regime' && <RegimeIntelligencePage />}
      {activeModule === 'backtesting' && (
        <BacktestingPage initialStrategyId={backtestStrategyId} />
      )}
      {activeModule === 'paper_trading' && (
        <PaperTradingPage
          prefillOrder={prefillOrder}
          liveRefreshTick={liveRefreshTick}
          onBotAction={syncMeta}
        />
      )}
      {activeModule === 'portfolio' && (
        <PortfolioPage
          onOpenAsset={(sym) => setDetailSymbol(sym)}
          liveRefreshTick={liveRefreshTick}
          onNavigate={setActiveModule}
        />
      )}
      {activeModule === 'portfolio_risk' && <PortfolioRiskPage />}
      {activeModule === 'trades' && <TradeHistoryPage />}
      {activeModule === 'ai_analyst' && <AIAnalystPage />}
      {activeModule === 'risk' && <RiskManagementPage />}
      {activeModule === 'news' && <MarketNewsPage />}
      {activeModule === 'alerts' && <AlertsPage onReadNotifications={() => setUnreadAlerts(0)} />}
      {activeModule === 'system' && <SystemMonitorPage />}
      {activeModule === 'data_reliability' && <DataReliabilityPage />}
      {activeModule === 'settings' && (
        <SettingsPage
          onBrandNameChange={(name) => setAppName(name)}
          onThemeChange={(th) => setTheme(th)}
        />
      )}
      {activeModule === 'connections' && <ConnectionsPage />}

      {/* Asset Technical Analysis Modal */}
      <AssetDetailModal
        symbol={detailSymbol}
        onClose={() => setDetailSymbol(null)}
        onTradeSymbol={(symbol, price, stopLoss, takeProfit) => {
          setPrefillOrder({ symbol, price, stopLoss, takeProfit });
          setActiveModule('paper_trading');
        }}
      />

      {/* Live Notification Toast */}
      {toast && (
        <div className="fixed bottom-16 lg:bottom-5 right-4 z-50 max-w-sm rounded-xl border border-sky-500/40 bg-white dark:bg-[#0F1623] p-3.5 shadow-2xl text-xs">
          <div className="font-semibold text-slate-900 dark:text-white">{toast.title}</div>
          <div className="mt-0.5 text-slate-600 dark:text-slate-300">{toast.message}</div>
        </div>
      )}
    </LayoutShell>
  );
}
