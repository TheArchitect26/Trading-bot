export const BRAND_CONFIG = {
  defaultName: 'QuantPilot',
  shortName: 'QuantPilot',
  tagline: 'Personal Quantitative Research & Paper Execution',
  versionLabel: 'Paper Mode',
};

export type NavModuleId =
  | 'overview'
  | 'scanner'
  | 'watchlists'
  | 'strategies'
  | 'validation'
  | 'regime'
  | 'backtesting'
  | 'paper_trading'
  | 'portfolio'
  | 'portfolio_risk'
  | 'trades'
  | 'ai_analyst'
  | 'risk'
  | 'news'
  | 'alerts'
  | 'system'
  | 'data_reliability'
  | 'settings'
  | 'connections';

export interface NavItem {
  id: NavModuleId;
  label: string;
  group: 'Trading Desk' | 'Quant & Risk' | 'Intelligence' | 'System';
}

export const NAV_ITEMS: NavItem[] = [
  { id: 'overview', label: 'Overview', group: 'Trading Desk' },
  { id: 'scanner', label: 'Market Scanner', group: 'Trading Desk' },
  { id: 'watchlists', label: 'Watchlists', group: 'Trading Desk' },
  { id: 'paper_trading', label: 'Paper Trading', group: 'Trading Desk' },
  { id: 'portfolio', label: 'Portfolio', group: 'Trading Desk' },
  { id: 'trades', label: 'Trade History', group: 'Trading Desk' },
  { id: 'regime', label: 'Regime Intelligence', group: 'Quant & Risk' },
  { id: 'strategies', label: 'Strategy Lab', group: 'Quant & Risk' },
  { id: 'validation', label: 'Validation Center', group: 'Quant & Risk' },
  { id: 'backtesting', label: 'Backtesting', group: 'Quant & Risk' },
  { id: 'portfolio_risk', label: 'Portfolio Risk', group: 'Quant & Risk' },
  { id: 'risk', label: 'Risk Management', group: 'Quant & Risk' },
  { id: 'ai_analyst', label: 'AI Analyst', group: 'Intelligence' },
  { id: 'news', label: 'Market News', group: 'Intelligence' },
  { id: 'alerts', label: 'Alerts', group: 'Intelligence' },
  { id: 'system', label: 'System Monitor', group: 'System' },
  { id: 'data_reliability', label: 'Data & Reliability', group: 'System' },
  { id: 'connections', label: 'API Connections', group: 'System' },
  { id: 'settings', label: 'Settings', group: 'System' },
];
