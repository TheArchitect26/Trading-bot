import type Database from 'better-sqlite3';
import { createHash } from 'crypto';

export interface MigrationDef {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
}

function addColumnIfMissing(db: Database.Database, table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export const MIGRATIONS: MigrationDef[] = [
  {
    version: 1,
    name: 'v2_phase1_data_integrity_and_reliability',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS data_quality_events (
          id TEXT PRIMARY KEY,
          symbol TEXT NOT NULL,
          provider TEXT NOT NULL,
          state TEXT NOT NULL,
          quality_score REAL NOT NULL,
          issues_json TEXT NOT NULL DEFAULT '[]',
          bars_checked INTEGER NOT NULL DEFAULT 0,
          is_simulated INTEGER NOT NULL DEFAULT 1,
          action_taken TEXT NOT NULL DEFAULT 'NONE',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS system_health_snapshots (
          id TEXT PRIMARY KEY,
          overall_status TEXT NOT NULL,
          response_level TEXT NOT NULL,
          db_integrity TEXT NOT NULL,
          bot_heartbeat_at TEXT,
          worker_heartbeat_at TEXT,
          data_status TEXT NOT NULL,
          reconciliation_ok INTEGER NOT NULL DEFAULT 1,
          details_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS backup_records (
          id TEXT PRIMARY KEY,
          file_path TEXT NOT NULL,
          size_bytes INTEGER NOT NULL DEFAULT 0,
          db_checksum TEXT NOT NULL,
          verified INTEGER NOT NULL DEFAULT 0,
          trigger_type TEXT NOT NULL DEFAULT 'manual',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS system_control_state (
          id TEXT PRIMARY KEY,
          response_level TEXT NOT NULL DEFAULT 'NORMAL',
          new_entries_blocked INTEGER NOT NULL DEFAULT 0,
          block_reason TEXT DEFAULT '',
          reconciliation_status TEXT NOT NULL DEFAULT 'OK',
          last_recovery_at TEXT,
          worker_heartbeat_at TEXT,
          updated_at TEXT NOT NULL
        );
      `);

      // Non-destructively extend V1 risk_events for Risk Event Center
      addColumnIfMissing(db, 'risk_events', 'category', `TEXT NOT NULL DEFAULT 'RISK_RULE'`);
      addColumnIfMissing(db, 'risk_events', 'triggering_value', `REAL`);
      addColumnIfMissing(db, 'risk_events', 'threshold', `REAL`);
      addColumnIfMissing(db, 'risk_events', 'resolution_state', `TEXT NOT NULL DEFAULT 'OPEN'`);
      addColumnIfMissing(db, 'risk_events', 'affected_entity', `TEXT`);
      addColumnIfMissing(db, 'risk_events', 'response_level', `TEXT NOT NULL DEFAULT 'NORMAL'`);
      addColumnIfMissing(db, 'risk_events', 'resolved_at', `TEXT`);

      // Extend bot_state with explicit heartbeat tracking
      addColumnIfMissing(db, 'bot_state', 'heartbeat_at', `TEXT`);

      const now = new Date().toISOString();
      db.prepare(`
        INSERT OR IGNORE INTO system_control_state (id, response_level, new_entries_blocked, block_reason, reconciliation_status, last_recovery_at, worker_heartbeat_at, updated_at)
        VALUES ('primary', 'NORMAL', 0, '', 'OK', ?, ?, ?)
      `).run(now, now, now);
    },
  },
  {
    version: 2,
    name: 'v2_phase2_market_regime',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS market_regimes (
          id TEXT PRIMARY KEY,
          symbol TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          regime TEXT NOT NULL,
          confidence REAL NOT NULL,
          trend_strength REAL NOT NULL,
          volatility_class TEXT NOT NULL,
          risk_environment TEXT NOT NULL,
          risk_multiplier REAL NOT NULL DEFAULT 1.0,
          suitable_strategies_json TEXT NOT NULL DEFAULT '[]',
          unsuitable_strategies_json TEXT NOT NULL DEFAULT '[]',
          reasons_json TEXT NOT NULL DEFAULT '[]',
          metrics_json TEXT NOT NULL DEFAULT '{}',
          config_version TEXT NOT NULL DEFAULT 'regime_v2.0',
          is_simulated INTEGER NOT NULL DEFAULT 1,
          computed_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 3,
    name: 'v3_phase3_strategy_validation',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS strategy_validation_runs (
          id TEXT PRIMARY KEY,
          strategy_id TEXT NOT NULL,
          strategy_name TEXT NOT NULL,
          strategy_version INTEGER NOT NULL DEFAULT 1,
          symbols_json TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          verdict TEXT NOT NULL,
          verdict_reasons_json TEXT NOT NULL DEFAULT '[]',
          summary_json TEXT NOT NULL DEFAULT '{}',
          sensitivity_json TEXT NOT NULL DEFAULT '[]',
          regime_perf_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS walk_forward_results (
          id TEXT PRIMARY KEY,
          validation_run_id TEXT NOT NULL,
          fold_index INTEGER NOT NULL,
          train_range TEXT NOT NULL,
          test_range TEXT NOT NULL,
          selected_stop_loss REAL NOT NULL,
          in_sample_return_pct REAL NOT NULL,
          in_sample_sharpe REAL NOT NULL,
          oos_return_pct REAL NOT NULL,
          oos_sharpe REAL NOT NULL,
          oos_drawdown_pct REAL NOT NULL,
          oos_trades INTEGER NOT NULL,
          FOREIGN KEY (validation_run_id) REFERENCES strategy_validation_runs(id) ON DELETE CASCADE
        );
      `);
    },
  },
  {
    version: 4,
    name: 'v4_phase4_monte_carlo',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS monte_carlo_runs (
          id TEXT PRIMARY KEY,
          source_label TEXT NOT NULL,
          strategy_id TEXT,
          method TEXT NOT NULL,
          seed INTEGER NOT NULL,
          simulations INTEGER NOT NULL,
          block_size INTEGER NOT NULL,
          horizon_trades INTEGER NOT NULL,
          initial_capital REAL NOT NULL,
          breach_daily_prob REAL NOT NULL,
          breach_dd_prob REAL NOT NULL,
          ruin_prob REAL NOT NULL,
          summary_json TEXT NOT NULL DEFAULT '{}',
          fan_curve_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS monte_carlo_percentiles (
          id TEXT PRIMARY KEY,
          monte_carlo_run_id TEXT NOT NULL,
          metric_name TEXT NOT NULL,
          p5 REAL NOT NULL,
          p25 REAL NOT NULL,
          p50 REAL NOT NULL,
          p75 REAL NOT NULL,
          p95 REAL NOT NULL,
          FOREIGN KEY (monte_carlo_run_id) REFERENCES monte_carlo_runs(id) ON DELETE CASCADE
        );
      `);
    },
  },
  {
    version: 5,
    name: 'v5_phase5_portfolio_intelligence',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS portfolio_exposures (
          id TEXT PRIMARY KEY,
          dimension TEXT NOT NULL,
          bucket TEXT NOT NULL,
          market_value REAL NOT NULL,
          weight_pct REAL NOT NULL,
          risk_contribution_pct REAL NOT NULL DEFAULT 0,
          recorded_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS correlation_snapshots (
          id TEXT PRIMARY KEY,
          symbols_json TEXT NOT NULL,
          matrix_json TEXT NOT NULL,
          avg_correlation REAL NOT NULL,
          max_pairwise_corr REAL NOT NULL,
          portfolio_volatility_pct REAL NOT NULL,
          portfolio_beta REAL NOT NULL,
          herfindahl_index REAL NOT NULL,
          recorded_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 6,
    name: 'v6_phase6_drift_execution_quality',
    up: (db) => {
      addColumnIfMissing(db, 'strategies', 'drift_state', `TEXT NOT NULL DEFAULT 'INSUFFICIENT_DATA'`);
      addColumnIfMissing(db, 'strategies', 'revalidation_required', `INTEGER NOT NULL DEFAULT 0`);
      addColumnIfMissing(db, 'strategies', 'last_validated_at', `TEXT`);

      db.exec(`
        CREATE TABLE IF NOT EXISTS strategy_health_snapshots (
          id TEXT PRIMARY KEY,
          strategy_id TEXT NOT NULL,
          strategy_name TEXT NOT NULL,
          health_state TEXT NOT NULL,
          sample_trades INTEGER NOT NULL,
          rolling_sharpe REAL NOT NULL,
          rolling_sortino REAL NOT NULL,
          rolling_win_rate_pct REAL NOT NULL,
          rolling_profit_factor REAL NOT NULL,
          rolling_expectancy REAL NOT NULL,
          rolling_drawdown_pct REAL NOT NULL,
          baseline_win_rate_pct REAL,
          baseline_sharpe REAL,
          drift_score REAL NOT NULL,
          reasons_json TEXT NOT NULL DEFAULT '[]',
          computed_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS strategy_drift_events (
          id TEXT PRIMARY KEY,
          strategy_id TEXT NOT NULL,
          strategy_name TEXT NOT NULL,
          previous_state TEXT NOT NULL,
          new_state TEXT NOT NULL,
          severity TEXT NOT NULL,
          details TEXT NOT NULL,
          requires_revalidation INTEGER NOT NULL DEFAULT 0,
          resolved INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS execution_simulations (
          id TEXT PRIMARY KEY,
          order_id TEXT,
          client_order_id TEXT,
          symbol TEXT NOT NULL,
          side TEXT NOT NULL,
          order_type TEXT NOT NULL,
          requested_qty REAL NOT NULL,
          filled_qty REAL NOT NULL,
          signal_price REAL NOT NULL,
          order_price REAL NOT NULL,
          fill_price REAL NOT NULL,
          spread_cost REAL NOT NULL,
          slippage_cost REAL NOT NULL,
          impact_cost REAL NOT NULL,
          fee REAL NOT NULL,
          total_friction_bps REAL NOT NULL,
          latency_ms INTEGER NOT NULL,
          status TEXT NOT NULL,
          rejection_reason TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS execution_metrics (
          id TEXT PRIMARY KEY,
          period_label TEXT NOT NULL,
          orders_count INTEGER NOT NULL,
          partial_fills INTEGER NOT NULL,
          rejected_or_expired INTEGER NOT NULL,
          avg_slippage_bps REAL NOT NULL,
          avg_latency_ms REAL NOT NULL,
          total_friction_dollars REAL NOT NULL,
          recorded_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 7,
    name: 'v7_phase7_8_research_catalysts_briefings',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS research_reports (
          id TEXT PRIMARY KEY,
          role TEXT NOT NULL,
          prompt TEXT NOT NULL,
          report_json TEXT NOT NULL,
          tools_used_json TEXT NOT NULL DEFAULT '[]',
          model TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS research_hypotheses (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          scope TEXT NOT NULL,
          strategy_id TEXT,
          thesis TEXT NOT NULL,
          expected_regime TEXT NOT NULL DEFAULT 'ANY',
          target_metric TEXT NOT NULL DEFAULT 'Sharpe > 1.0',
          status TEXT NOT NULL DEFAULT 'OPEN',
          validation_run_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS research_outcomes (
          id TEXT PRIMARY KEY,
          hypothesis_id TEXT NOT NULL,
          result_status TEXT NOT NULL,
          observed_value TEXT NOT NULL,
          summary TEXT NOT NULL,
          recorded_at TEXT NOT NULL,
          FOREIGN KEY (hypothesis_id) REFERENCES research_hypotheses(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS market_events (
          id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL,
          symbol TEXT NOT NULL,
          title TEXT NOT NULL,
          event_date TEXT NOT NULL,
          impact_level TEXT NOT NULL,
          source TEXT NOT NULL,
          is_simulated INTEGER NOT NULL DEFAULT 1,
          risk_window_hours INTEGER NOT NULL DEFAULT 24,
          notes TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS daily_briefings (
          id TEXT PRIMARY KEY,
          report_type TEXT NOT NULL,
          session_date TEXT NOT NULL,
          summary_json TEXT NOT NULL,
          markdown_body TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 8,
    name: 'v8_autonomous_self_training',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS training_sessions (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'IDLE',
          duration_days REAL NOT NULL DEFAULT 7,
          interval_minutes REAL NOT NULL DEFAULT 5,
          auto_promote INTEGER NOT NULL DEFAULT 1,
          run_paper_bot INTEGER NOT NULL DEFAULT 1,
          started_at TEXT NOT NULL,
          target_end_at TEXT NOT NULL,
          last_epoch_at TEXT,
          next_epoch_at TEXT,
          epochs_completed INTEGER NOT NULL DEFAULT 0,
          promotions_count INTEGER NOT NULL DEFAULT 0,
          current_strategy_index INTEGER NOT NULL DEFAULT 0,
          summary TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS training_iterations (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          epoch_num INTEGER NOT NULL,
          strategy_id TEXT NOT NULL,
          strategy_name TEXT NOT NULL,
          strategy_key TEXT NOT NULL,
          previous_version INTEGER NOT NULL,
          new_version INTEGER,
          regime_context TEXT NOT NULL,
          incumbent_score REAL NOT NULL,
          candidate_score REAL NOT NULL,
          incumbent_oos_sharpe REAL NOT NULL,
          candidate_oos_sharpe REAL NOT NULL,
          candidate_oos_return_pct REAL NOT NULL,
          candidate_oos_drawdown_pct REAL NOT NULL,
          verdict TEXT NOT NULL,
          promoted INTEGER NOT NULL DEFAULT 0,
          candidate_params_json TEXT NOT NULL,
          incumbent_params_json TEXT NOT NULL,
          notes TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          FOREIGN KEY (session_id) REFERENCES training_sessions(id) ON DELETE CASCADE
        );
      `);
    },
  },
  {
    version: 9,
    name: 'v9_ai_brain_decisions',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_brain_decisions (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          symbol TEXT,
          strategy_id TEXT,
          strategy_name TEXT,
          action TEXT,
          ai_verdict TEXT NOT NULL,
          confidence_pct INTEGER NOT NULL DEFAULT 50,
          size_multiplier REAL NOT NULL DEFAULT 1.0,
          thesis TEXT NOT NULL,
          risk_flags_json TEXT NOT NULL DEFAULT '[]',
          suggested_params_json TEXT,
          model TEXT NOT NULL,
          latency_ms INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ai_brain_decisions_created ON ai_brain_decisions(created_at DESC);
      `);
    },
  },
  {
    version: 10,
    name: 'v10_remove_alpaca',
    up: (db) => {
      db.prepare(`DELETE FROM broker_connections WHERE provider = ?`).run('alpaca_paper');
    },
  },
  {
    version: 11,
    name: 'v11_clear_mockup_data',
    up: (db) => {
      const now = new Date().toISOString();
      const today = now.slice(0, 10);

      // Clear mock & pre-testing paper ledger activity
      db.exec(`
        DELETE FROM positions;
        DELETE FROM fills;
        DELETE FROM orders;
        DELETE FROM trades;
        DELETE FROM portfolio_snapshots;
        DELETE FROM portfolio_exposures;
        DELETE FROM correlation_snapshots;
        DELETE FROM execution_metrics;
        DELETE FROM execution_simulations;
        DELETE FROM signals;
        DELETE FROM bot_runs;
        DELETE FROM backtests;
        DELETE FROM walk_forward_results;
        DELETE FROM strategy_validation_runs;
        DELETE FROM strategy_health_snapshots;
        DELETE FROM strategy_drift_events;
        DELETE FROM monte_carlo_percentiles;
        DELETE FROM monte_carlo_runs;
        DELETE FROM market_regimes;
        DELETE FROM training_iterations;
        DELETE FROM training_sessions;
        DELETE FROM ai_brain_decisions;
        DELETE FROM ai_messages;
        DELETE FROM research_reports;
        DELETE FROM research_outcomes;
        DELETE FROM research_hypotheses;
        DELETE FROM daily_briefings;
        DELETE FROM alerts;
        DELETE FROM notifications;
        DELETE FROM risk_events;
        DELETE FROM data_quality_events;
        DELETE FROM system_health_snapshots;
        DELETE FROM system_logs;
        DELETE FROM audit_logs;
        DELETE FROM news_articles WHERE is_simulated = 1;
        DELETE FROM market_events WHERE is_simulated = 1;
      `);

      // Reset primary paper account cleanly to $100,000 if already present
      const acct = db.prepare(`SELECT id FROM trading_accounts WHERE id = 'paper_primary'`).get();
      if (acct) {
        db.prepare(`
          UPDATE trading_accounts
          SET starting_balance = 100000,
              cash_balance = 100000,
              peak_equity = 100000,
              daily_start_equity = 100000,
              realized_pnl = 0,
              updated_at = ?
          WHERE id = 'paper_primary'
        `).run(now);
        db.prepare(`
          INSERT OR REPLACE INTO portfolio_snapshots (id, account_id, date, equity, cash, daily_pnl, is_simulated)
          VALUES (?, 'paper_primary', ?, 100000, 100000, 0, 0)
        `).run(`snap_init_${today}`, today);
      }

      // Reset fabricated baseline strategy performance metrics & drift state
      db.prepare(`
        UPDATE strategies
        SET performance_json = '{"winRate":0,"profitFactor":0,"trades":0}',
            drift_state = 'HEALTHY',
            revalidation_required = 0,
            updated_at = ?
      `).run(now);

      // Reset bot state to idle with clean counters
      db.prepare(`
        UPDATE bot_state
        SET status = 'STOPPED',
            current_activity = 'Idle — Ready to scan in Paper Mode',
            last_scan_at = NULL,
            next_scan_at = NULL,
            trade_count_today = 0,
            error_count = 0,
            kill_switch_active = 0,
            updated_at = ?
        WHERE id = 'bot_primary'
      `).run(now);

      // Reset system control state to clean NORMAL
      db.prepare(`
        UPDATE system_control_state
        SET response_level = 'NORMAL',
            new_entries_blocked = 0,
            block_reason = '',
            reconciliation_status = 'OK',
            updated_at = ?
        WHERE id = 'primary'
      `).run(now);
    },
  },
  {
    version: 12,
    name: 'v12_trading_styles_and_learning',
    up: (db) => {
      const now = new Date().toISOString();

      // Shut down any lingering 7-day training sessions permanently
      try {
        db.prepare(`
          UPDATE training_sessions
          SET status = 'STOPPED',
              summary = 'Replaced by live demo-account AI learning',
              updated_at = ?
          WHERE status IN ('RUNNING', 'PAUSED', 'QUEUED')
        `).run(now);
      } catch {
        // Table may not exist on isolated schemas
      }

      // Persisted Gemini live paper-trade learning memory
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_learning_memory (
          id TEXT PRIMARY KEY,
          trading_style TEXT NOT NULL DEFAULT 'DAY_TRADING',
          category TEXT NOT NULL DEFAULT 'ENTRY',
          symbol TEXT,
          lesson TEXT NOT NULL,
          confidence_pct INTEGER NOT NULL DEFAULT 70,
          trades_analyzed INTEGER NOT NULL DEFAULT 0,
          applied_changes_json TEXT,
          active INTEGER NOT NULL DEFAULT 1,
          model TEXT NOT NULL DEFAULT 'gemini-4-hydrogen',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ai_learning_created ON ai_learning_memory(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_ai_learning_style_active ON ai_learning_memory(trading_style, active);
      `);

      // Safe idempotent ALTER TABLE helper
      const ensureColumn = (table: string, col: string, ddl: string) => {
        const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === col)) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
        }
      };

      ensureColumn('positions', 'trading_style', `TEXT NOT NULL DEFAULT 'DAY_TRADING'`);
      ensureColumn('positions', 'high_water_price', `REAL`);
      ensureColumn('positions', 'trailing_stop_pct', `REAL`);
      ensureColumn('positions', 'max_hold_minutes', `INTEGER NOT NULL DEFAULT 180`);

      ensureColumn('trades', 'trading_style', `TEXT NOT NULL DEFAULT 'DAY_TRADING'`);
      ensureColumn('trades', 'allocated_usd', `REAL NOT NULL DEFAULT 0`);
      ensureColumn('trades', 'hold_minutes', `REAL NOT NULL DEFAULT 0`);
      ensureColumn('trades', 'exit_category', `TEXT NOT NULL DEFAULT 'MANUAL'`);
    },
  },
  {
    version: 13,
    name: 'v13_market_bars_and_data_gates',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS market_bars (
          id TEXT PRIMARY KEY,
          symbol TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          open REAL NOT NULL,
          high REAL NOT NULL,
          low REAL NOT NULL,
          close REAL NOT NULL,
          volume REAL NOT NULL DEFAULT 0,
          source TEXT NOT NULL,
          is_simulated INTEGER NOT NULL DEFAULT 0,
          fetched_at TEXT NOT NULL,
          UNIQUE(symbol, timeframe, timestamp)
        );
        CREATE INDEX IF NOT EXISTS idx_market_bars_lookup ON market_bars(symbol, timeframe, timestamp DESC);

        CREATE TABLE IF NOT EXISTS trainer_runtime_state (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'PAUSED_NO_LIVE_DATA',
          paused INTEGER NOT NULL DEFAULT 1,
          reason TEXT NOT NULL DEFAULT 'Training paused: no live data',
          min_bars_required INTEGER NOT NULL DEFAULT 250,
          epochs_completed INTEGER NOT NULL DEFAULT 0,
          promotions_count INTEGER NOT NULL DEFAULT 0,
          last_run_at TEXT,
          next_run_at TEXT,
          details_json TEXT NOT NULL DEFAULT '{}',
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS holdout_windows_used (
          window_key TEXT PRIMARY KEY,
          strategy_id TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          start_ts TEXT NOT NULL,
          end_ts TEXT NOT NULL,
          used_at TEXT NOT NULL
        );
      `);

      const now = new Date().toISOString();
      db.prepare(`
        INSERT OR IGNORE INTO trainer_runtime_state (id, status, paused, reason, min_bars_required, epochs_completed, promotions_count, details_json, updated_at)
        VALUES ('primary', 'PAUSED_NO_LIVE_DATA', 1, 'Training paused: no live data', 250, 0, 0, '{}', ?)
      `).run(now);

      addColumnIfMissing(db, 'trades', 'data_source', `TEXT NOT NULL DEFAULT 'demo_sim'`);
      addColumnIfMissing(db, 'trades', 'signal_price', `REAL`);
      addColumnIfMissing(db, 'trades', 'fill_slippage_bps', `REAL NOT NULL DEFAULT 0`);
      addColumnIfMissing(db, 'trades', 'mae_pct', `REAL`);
      addColumnIfMissing(db, 'trades', 'mfe_pct', `REAL`);
      addColumnIfMissing(db, 'signals', 'data_source', `TEXT NOT NULL DEFAULT 'demo_sim'`);
    },
  },
  {
    version: 14,
    name: 'v14_meta_labeling_and_models',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS signal_dataset (
          id TEXT PRIMARY KEY,
          signal_id TEXT,
          timestamp TEXT NOT NULL,
          symbol TEXT NOT NULL,
          timeframe TEXT NOT NULL DEFAULT '1D',
          strategy_id TEXT NOT NULL,
          strategy_name TEXT NOT NULL,
          action TEXT NOT NULL,
          regime TEXT NOT NULL DEFAULT 'UNKNOWN',
          sector TEXT NOT NULL DEFAULT 'Other',
          asset_class TEXT NOT NULL DEFAULT 'stock',
          data_source TEXT NOT NULL DEFAULT 'demo_sim',
          entry_price REAL NOT NULL,
          stop_loss REAL,
          take_profit REAL,
          features_json TEXT NOT NULL,
          rsi14 REAL,
          macd REAL,
          macd_hist REAL,
          bb_pct_b REAL,
          bb_zscore REAL,
          atr_pct REAL,
          relative_volume REAL,
          trend_strength REAL,
          rs_vs_spy REAL,
          ret_1d_pct REAL,
          ret_5d_pct REAL,
          ret_20d_pct REAL,
          volatility_rank REAL,
          time_of_day_hour REAL,
          day_of_week INTEGER,
          sector_code INTEGER,
          risk_decision TEXT NOT NULL DEFAULT 'SKIPPED',
          risk_approved INTEGER NOT NULL DEFAULT 0,
          risk_notes TEXT DEFAULT '',
          ai_verdict TEXT NOT NULL DEFAULT 'NOT_RUN',
          ai_confidence_pct REAL,
          outcome_status TEXT NOT NULL DEFAULT 'PENDING',
          label INTEGER,
          triple_barrier_outcome TEXT,
          realized_return_pct REAL,
          mae_pct REAL,
          mfe_pct REAL,
          horizon_bars INTEGER NOT NULL DEFAULT 10,
          labelled_at TEXT,
          meta_model_version INTEGER,
          meta_prob_raw REAL,
          meta_prob_calibrated REAL,
          meta_decision TEXT,
          kelly_fraction REAL NOT NULL DEFAULT 0,
          baseline_return_pct REAL,
          final_action_status TEXT NOT NULL DEFAULT 'SKIPPED',
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_signal_dataset_status ON signal_dataset(outcome_status, data_source, timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_signal_dataset_symbol ON signal_dataset(symbol, timeframe, timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_signal_dataset_model ON signal_dataset(meta_model_version, outcome_status);

        CREATE TABLE IF NOT EXISTS model_versions (
          id TEXT PRIMARY KEY,
          version INTEGER NOT NULL UNIQUE,
          model_type TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'SHADOW',
          train_start TEXT NOT NULL,
          train_end TEXT NOT NULL,
          sample_count INTEGER NOT NULL,
          threshold REAL NOT NULL DEFAULT 0.55,
          metrics_json TEXT NOT NULL DEFAULT '{}',
          calibration_json TEXT NOT NULL DEFAULT '[]',
          feature_importances_json TEXT NOT NULL DEFAULT '{}',
          artifact_json TEXT NOT NULL DEFAULT '{}',
          shadow_trades_evaluated INTEGER NOT NULL DEFAULT 0,
          shadow_model_expectancy REAL NOT NULL DEFAULT 0,
          shadow_baseline_expectancy REAL NOT NULL DEFAULT 0,
          shadow_beats_baseline INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          activated_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_model_versions_status ON model_versions(status, version DESC);
      `);
    },
  },
  {
    version: 15,
    name: 'v15_challenger_and_evidence_lessons',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS strategy_challengers (
          id TEXT PRIMARY KEY,
          strategy_id TEXT NOT NULL,
          strategy_name TEXT NOT NULL,
          incumbent_version INTEGER NOT NULL DEFAULT 1,
          candidate_version INTEGER NOT NULL DEFAULT 2,
          candidate_label TEXT NOT NULL DEFAULT '',
          candidate_params_json TEXT NOT NULL,
          incumbent_params_json TEXT NOT NULL,
          holdout_window_key TEXT,
          validation_summary_json TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'CHALLENGER',
          size_multiplier REAL NOT NULL DEFAULT 0.5,
          min_live_trades INTEGER NOT NULL DEFAULT 20,
          trades_completed INTEGER NOT NULL DEFAULT 0,
          wins_count INTEGER NOT NULL DEFAULT 0,
          challenger_pnl REAL NOT NULL DEFAULT 0,
          incumbent_expectancy REAL NOT NULL DEFAULT 0,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          rollback_reason TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_strategy_challengers_active ON strategy_challengers(strategy_id, status, started_at DESC);
      `);

      addColumnIfMissing(db, 'positions', 'challenger_id', `TEXT`);
      addColumnIfMissing(db, 'trades', 'challenger_id', `TEXT`);
      addColumnIfMissing(db, 'signals', 'challenger_id', `TEXT`);

      // Additive evidence, significance, and expiry columns for Phase 4 AI learning memory
      addColumnIfMissing(db, 'ai_learning_memory', 'evidence_trades', `INTEGER NOT NULL DEFAULT 0`);
      addColumnIfMissing(db, 'ai_learning_memory', 'win_rate_pct', `REAL`);
      addColumnIfMissing(db, 'ai_learning_memory', 'expectancy', `REAL`);
      addColumnIfMissing(db, 'ai_learning_memory', 'p_value', `REAL`);
      addColumnIfMissing(db, 'ai_learning_memory', 'significance_passed', `INTEGER NOT NULL DEFAULT 0`);
      addColumnIfMissing(db, 'ai_learning_memory', 'last_retested_at', `TEXT`);
      addColumnIfMissing(db, 'ai_learning_memory', 'expires_at', `TEXT`);
    },
  },
];

export function runMigrations(db: Database.Database): Array<{ version: number; name: string; appliedAt: string }> {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set<number>(
    (db.prepare(`SELECT version FROM schema_migrations`).all() as Array<{ version: number }>).map((r) => r.version)
  );

  const newlyApplied: Array<{ version: number; name: string; appliedAt: string }> = [];

  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    const checksum = createHash('sha256').update(`${m.version}:${m.name}:${m.up.toString()}`).digest('hex').slice(0, 16);
    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      m.up(db);
      db.prepare(`INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)`).run(
        m.version,
        m.name,
        checksum,
        now
      );
    });
    tx();
    newlyApplied.push({ version: m.version, name: m.name, appliedAt: now });
  }

  return newlyApplied;
}

export function getMigrationHistory(db: Database.Database) {
  return db.prepare(`SELECT version, name, checksum, applied_at as appliedAt FROM schema_migrations ORDER BY version ASC`).all();
}
