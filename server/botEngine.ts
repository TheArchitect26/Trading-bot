import { randomUUID } from 'crypto';
import {
  db,
  addAuditLog,
  addSystemLog,
  executePaperOrderTx,
  getPaperAccountSummary,
  getSetting,
} from './db';
import { pythonEngine } from './pythonBridge';
import { marketData } from './providers/marketData';
import { dispatchNotification } from './providers/notifications';
import { getSystemControlState, recordRiskEventV2 } from './recovery';
import { checkUpcomingCatalysts } from './researchService';
import { aiBrain } from './aiBrain';

export type BotStateStatus =
  | 'OFFLINE'
  | 'STOPPED'
  | 'SCANNING'
  | 'ANALYSING'
  | 'SIGNAL_GENERATED'
  | 'RISK_CHECK'
  | 'ORDER_PENDING'
  | 'POSITION_OPEN'
  | 'MANAGING_POSITION'
  | 'EXITING'
  | 'PAUSED'
  | 'ERROR';

type BotBroadcastFn = (event: string, payload: any) => void;

class AutomatedBotEngine {
  private timer: NodeJS.Timeout | null = null;
  private isCycleRunning = false;
  private broadcaster: BotBroadcastFn = () => {};
  private onKillSwitchHook: (() => void) | null = null;

  public setBroadcaster(fn: BotBroadcastFn) {
    this.broadcaster = fn;
  }

  public setOnKillSwitch(fn: () => void) {
    this.onKillSwitchHook = fn;
  }

  public clearTimersOnly() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public resumeOnBoot() {
    const row = db.prepare(`SELECT status, kill_switch_active FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (!row || row.kill_switch_active) return;
    const activeStatuses = ['SCANNING', 'ANALYSING', 'SIGNAL_GENERATED', 'RISK_CHECK', 'ORDER_PENDING', 'POSITION_OPEN', 'MANAGING_POSITION', 'EXITING'];
    if (activeStatuses.includes(row.status)) {
      addSystemLog('INFO', 'BotEngine', 'Auto-resuming automated paper bot after restart', `Previous state: ${row.status}`);
      this.start();
    }
  }

  public getState() {
    const row = db.prepare(`SELECT * FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    const recentRuns = db.prepare(`SELECT * FROM bot_runs ORDER BY started_at DESC LIMIT 10`).all() as any[];
    const recentSignals = db.prepare(`SELECT * FROM signals ORDER BY created_at DESC LIMIT 20`).all() as any[];
    const logs = db.prepare(`SELECT * FROM system_logs WHERE component IN ('BotEngine', 'RiskEngine', 'PaperEngine') ORDER BY created_at DESC LIMIT 40`).all() as any[];
    const account = getPaperAccountSummary();

    return {
      status: (row?.status || 'STOPPED') as BotStateStatus,
      currentActivity: row?.current_activity || 'Idle',
      currentStrategy: row?.current_strategy || 'Adaptive Momentum',
      lastScanAt: row?.last_scan_at || null,
      nextScanAt: row?.next_scan_at || null,
      scanIntervalSec: row?.scan_interval_sec || 30,
      tradeCountToday: row?.trade_count_today || 0,
      errorCount: row?.error_count || 0,
      killSwitchActive: Boolean(row?.kill_switch_active),
      todayPnl: account.dailyPnl,
      updatedAt: row?.updated_at || new Date().toISOString(),
      recentRuns,
      recentSignals,
      logs,
    };
  }

  private setState(status: BotStateStatus, activity: string, extra?: Partial<{ currentStrategy: string; lastScanAt: string; nextScanAt: string | null; errorCountInc: boolean; tradeCountInc: boolean }>) {
    const now = new Date().toISOString();
    const cur = db.prepare(`SELECT * FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    const errCount = (cur?.error_count || 0) + (extra?.errorCountInc ? 1 : 0);
    const trCount = (cur?.trade_count_today || 0) + (extra?.tradeCountInc ? 1 : 0);

    db.prepare(`
      UPDATE bot_state
      SET status = ?, current_activity = ?,
          current_strategy = COALESCE(?, current_strategy),
          last_scan_at = COALESCE(?, last_scan_at),
          next_scan_at = ?,
          error_count = ?,
          trade_count_today = ?,
          heartbeat_at = ?,
          updated_at = ?
      WHERE id = 'bot_primary'
    `).run(
      status,
      activity,
      extra?.currentStrategy ?? null,
      extra?.lastScanAt ?? null,
      extra?.nextScanAt !== undefined ? extra.nextScanAt : cur?.next_scan_at ?? null,
      errCount,
      trCount,
      now,
      now
    );

    this.broadcaster('bot:state', this.getState());
  }

  public start() {
    const row = db.prepare(`SELECT * FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (row?.kill_switch_active) {
      db.prepare(`UPDATE bot_state SET kill_switch_active = 0 WHERE id = 'bot_primary'`).run();
      addAuditLog('user', 'KILL_SWITCH_RESET', 'bot_primary', 'Kill switch cleared on bot start');
    }
    const tradingCfg = getSetting('trading', { scanIntervalSec: 30 });
    const intervalSec = Math.max(10, Number(tradingCfg.scanIntervalSec || 30));
    db.prepare(`UPDATE bot_state SET scan_interval_sec = ? WHERE id = 'bot_primary'`).run(intervalSec);

    if (this.timer) clearInterval(this.timer);
    this.setState('SCANNING', 'Bot started — initiating first market scan');
    addSystemLog('INFO', 'BotEngine', 'Automated paper bot started', `Scan interval: ${intervalSec}s`);
    addAuditLog('user', 'BOT_START', 'bot_primary', `Interval ${intervalSec}s`);

    // Immediate cycle
    void this.runCycle();
    this.timer = setInterval(() => {
      void this.runCycle();
    }, intervalSec * 1000);

    return this.getState();
  }

  public pause() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.setState('PAUSED', 'Paused by user — monitoring suspended (existing stops preserved)', { nextScanAt: null });
    addSystemLog('INFO', 'BotEngine', 'Bot paused by user');
    return this.getState();
  }

  public resume() {
    const row = db.prepare(`SELECT * FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (row?.kill_switch_active) {
      throw new Error('Cannot resume while Emergency Kill Switch is active. Use Start to reset kill switch.');
    }
    return this.start();
  }

  public stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.setState('STOPPED', 'Stopped by user — idle in Paper Mode', { nextScanAt: null });
    addSystemLog('INFO', 'BotEngine', 'Bot stopped cleanly');
    return this.getState();
  }

  public async emergencyKillSwitch() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const now = new Date().toISOString();
    // Cancel all pending orders
    const cancelled = db.prepare(`UPDATE orders SET status = 'CANCELLED' WHERE account_id = 'paper_primary' AND status = 'PENDING'`).run();
    db.prepare(`UPDATE bot_state SET kill_switch_active = 1, status = 'STOPPED', current_activity = 'EMERGENCY KILL SWITCH ACTIVATED — All pending orders cancelled', next_scan_at = NULL, updated_at = ? WHERE id = 'bot_primary'`).run(now);

    db.prepare(`INSERT INTO risk_events (id, severity, rule_name, symbol, action_taken, details, created_at) VALUES (?, 'CRITICAL', 'EMERGENCY_KILL_SWITCH', NULL, 'HALTED_BOT_AND_CANCELLED_ORDERS', ?, ?)`)
      .run(randomUUID(), `Kill switch triggered. ${cancelled.changes} pending orders cancelled.`, now);

    addSystemLog('WARN', 'BotEngine', 'Emergency Kill Switch activated', `${cancelled.changes} pending orders cancelled`);
    addAuditLog('user', 'EMERGENCY_KILL_SWITCH', 'bot_primary', `Cancelled ${cancelled.changes} pending orders`);

    await dispatchNotification({
      severity: 'error',
      title: 'Emergency Kill Switch Activated',
      message: `Bot halted immediately and ${cancelled.changes} pending paper orders were cancelled.`,
      sendTelegram: true,
      sendEmailWebhook: true,
    });

    this.onKillSwitchHook?.();
    this.broadcaster('bot:state', this.getState());
    return this.getState();
  }

  public async runCycle() {
    const curState = db.prepare(`SELECT * FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (this.isCycleRunning || curState?.kill_switch_active) return;
    this.isCycleRunning = true;
    const runId = randomUUID();
    const startedAt = new Date().toISOString();

    let scannedCount = 0;
    let signalsCount = 0;
    let ordersPlaced = 0;
    let vetoedCount = 0;

    try {
      const tradingCfg = getSetting<Record<string, any>>('trading', { scanIntervalSec: 30, feeBps: 5, slippageBps: 5, paperAutoExecute: true });
      const riskCfg = getSetting<Record<string, any>>('risk', {});
      const intervalSec = Math.max(10, Number(tradingCfg.scanIntervalSec || 30));

      marketData.advanceDemoTick();
      this.setState('SCANNING', 'Scanning asset universe & calculating Python technical indicators...');

      const scanRes = await marketData.scanMarket({});
      scannedCount = scanRes.totalScanned || 0;
      const priceMap = new Map<string, any>();
      for (const item of scanRes.items || []) {
        priceMap.set(item.symbol, item);
      }

      // Update live mark-to-market prices on open paper positions & check pending limit orders
      const openPositions = db.prepare(`SELECT * FROM positions WHERE account_id = 'paper_primary'`).all() as any[];
      for (const pos of openPositions) {
        const latest = priceMap.get(pos.symbol);
        if (latest) {
          db.prepare(`UPDATE positions SET current_price = ?, updated_at = ? WHERE id = ?`)
            .run(latest.lastPrice, new Date().toISOString(), pos.id);
        }
      }

      // Check SL / TP on open positions
      this.setState('MANAGING_POSITION', `Monitoring ${openPositions.length} open paper positions for SL/TP exits...`);
      const refreshedPositions = db.prepare(`SELECT * FROM positions WHERE account_id = 'paper_primary'`).all() as any[];
      for (const pos of refreshedPositions) {
        const curP = pos.current_price;
        let exitReason: string | null = null;
        if (pos.stop_loss && curP <= pos.stop_loss) {
          exitReason = `Stop-Loss triggered at $${curP.toFixed(2)} (SL $${pos.stop_loss})`;
        } else if (pos.take_profit && curP >= pos.take_profit) {
          exitReason = `Take-Profit target hit at $${curP.toFixed(2)} (TP $${pos.take_profit})`;
        }
        if (exitReason) {
          this.setState('EXITING', `Closing ${pos.symbol}: ${exitReason}`);
          const exitClientId = `bot_exit_${pos.symbol}_${Date.now()}`;
          executePaperOrderTx({
            clientOrderId: exitClientId,
            symbol: pos.symbol,
            side: 'SELL',
            orderType: 'MARKET',
            qty: pos.qty,
            marketPrice: curP,
            strategyId: pos.strategy_id,
            strategyName: pos.strategy_name,
            source: 'bot_exit',
            reasoning: exitReason,
            feeBps: tradingCfg.feeBps,
            slippageBps: tradingCfg.slippageBps,
          });
          ordersPlaced++;
          addSystemLog('INFO', 'PaperEngine', `Bot closed ${pos.symbol}`, exitReason);
          await dispatchNotification({
            severity: exitReason.includes('Take-Profit') ? 'success' : 'warning',
            title: `Position Closed: ${pos.symbol}`,
            message: exitReason,
            symbol: pos.symbol,
          });
        }
      }

      // Evaluate enabled strategies in Python
      this.setState('ANALYSING', 'Evaluating enabled quantitative strategies in Python...');
      const strategies = db
        .prepare(`SELECT id, key, name, timeframe, parameters_json, risk_rules_json, enabled, drift_state, revalidation_required FROM strategies WHERE enabled = 1`)
        .all()
        .map((s: any) => ({
          id: s.id,
          key: s.key,
          name: s.name,
          timeframe: s.timeframe,
          parameters: JSON.parse(s.parameters_json),
          riskRules: JSON.parse(s.risk_rules_json),
          enabled: Boolean(s.enabled),
          driftState: s.drift_state || 'INSUFFICIENT_DATA',
          revalidationRequired: Boolean(s.revalidation_required),
        }));

      const activeAccount = getPaperAccountSummary();
      const openSymbols = activeAccount.positions.map((p: any) => p.symbol);
      const pendingOrders = db.prepare(`SELECT * FROM orders WHERE account_id = 'paper_primary' AND status = 'PENDING'`).all() as any[];

      const cycleSymbols = Array.from(
        new Set([
          'SPY',
          'BTC-USD',
          ...openSymbols,
          ...(scanRes.items || []).slice(0, 10).map((i: any) => i.symbol),
        ])
      );
      const liveExternalBars = marketData.isLiveEnabled()
        ? await marketData.fetchBatchBars(cycleSymbols, 260)
        : undefined;

      const evalRes = await pythonEngine.call<{ signals: any[] }>('evaluate_strategies', {
        strategies,
        openSymbols,
        externalBars: liveExternalBars,
        tickOffset: marketData.advanceDemoTick() * 0.25,
      });

      const signals = evalRes.signals || [];
      signalsCount = signals.length;

      // Evaluate current Market Regime (SPY equities/ETF benchmark & BTC-USD crypto benchmark)
      const [eqRegime, cryptoRegime] = await Promise.all([
        pythonEngine.call('detect_regime', { symbol: 'SPY', timeframe: '1D', externalBars: liveExternalBars }),
        pythonEngine.call('detect_regime', { symbol: 'BTC-USD', timeframe: '1D', externalBars: liveExternalBars }),
      ]);
      const insRegime = db.prepare(`
        INSERT INTO market_regimes (
          id, symbol, timeframe, regime, confidence, trend_strength, volatility_class, risk_environment,
          risk_multiplier, suitable_strategies_json, unsuitable_strategies_json, reasons_json, metrics_json,
          config_version, is_simulated, computed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const regNow = new Date().toISOString();
      for (const r of [eqRegime, cryptoRegime]) {
        if (!r?.regime) continue;
        insRegime.run(
          randomUUID(),
          r.symbol,
          r.timeframe,
          r.regime,
          r.confidence,
          r.trendStrength,
          r.volatilityClass,
          r.riskEnvironment,
          r.riskMultiplier,
          JSON.stringify(r.suitableStrategies || []),
          JSON.stringify(r.unsuitableStrategies || []),
          JSON.stringify(r.reasons || []),
          JSON.stringify(r.metrics || {}),
          r.version || 'regime_v2.0',
          r.isSimulated ? 1 : 0,
          regNow
        );
      }

      // Check recent loss streak for cooldown/consecutive loss guard
      const lastTrades = db.prepare(`SELECT pnl, exit_date FROM trades WHERE account_id = 'paper_primary' ORDER BY exit_date DESC LIMIT 5`).all() as any[];
      let consecutiveLosses = 0;
      for (const tr of lastTrades) {
        if (tr.pnl < 0) consecutiveLosses++;
        else break;
      }
      const lastLossTime = lastTrades[0] && lastTrades[0].pnl < 0 ? new Date(lastTrades[0].exit_date).getTime() : 0;
      const cooldownMins = Number(riskCfg.cooldownMinutesAfterLoss || 60);
      const inCooldown = lastLossTime > 0 && Date.now() - lastLossTime < cooldownMins * 60000;

      const stratKeyById = new Map<string, string>(strategies.map((s) => [s.id, s.key]));
      const stratMetaById = new Map<string, any>(strategies.map((s) => [s.id, s]));

      // Process top signals (cap at 2 orders per cycle)
      for (const sig of signals.slice(0, 4)) {
        this.setState('SIGNAL_GENERATED', `${sig.action} signal on ${sig.symbol} via ${sig.strategyName}`, {
          currentStrategy: sig.strategyName,
        });

        // Skip if already a pending order for symbol
        if (pendingOrders.some((o) => o.symbol === sig.symbol)) continue;

        const stratObj = stratMetaById.get(sig.strategyId);
        if (sig.action === 'BUY' && stratObj && (stratObj.revalidationRequired || stratObj.driftState === 'SUSPENDED' || stratObj.driftState === 'DEGRADED')) {
          vetoedCount++;
          addSystemLog(
            'WARN',
            'DriftGuard',
            `Blocked BUY ${sig.symbol} (${sig.strategyName})`,
            `Strategy state=${stratObj.driftState}; revalidation required before resuming entries.`
          );
          continue;
        }

        const sigRegime = sig.assetClass === 'crypto' ? cryptoRegime : eqRegime;
        const sKey = stratKeyById.get(sig.strategyId) || '';
        const unsuitableList: string[] = sigRegime?.unsuitableStrategies || [];
        if (sig.action === 'BUY' && sKey && unsuitableList.includes(sKey)) {
          vetoedCount++;
          addSystemLog(
            'INFO',
            'BotEngine',
            `Regime filter skipped BUY ${sig.symbol} (${sig.strategyName})`,
            `Current ${sigRegime.symbol} regime=${sigRegime.regime} (${sigRegime.riskEnvironment})`
          );
          continue;
        }

        this.setState('RISK_CHECK', `Running deterministic Python risk veto check for ${sig.symbol}...`);
        const freshAccount = getPaperAccountSummary();
        const existingPos = freshAccount.positions.find((p: any) => p.symbol === sig.symbol);

        const catalystCheck = sig.action === 'BUY' ? checkUpcomingCatalysts(sig.symbol, 24) : { highImpactRisk: false, events: [] };
        const catalystMult = catalystCheck.highImpactRisk ? 0.5 : 1.0;
        if (catalystCheck.highImpactRisk) {
          addSystemLog(
            'INFO',
            'CatalystGuard',
            `Pre-event risk window active for ${sig.symbol}`,
            `Scaling sizing 0.5x due to ${catalystCheck.events.map((e: any) => e.title).join(', ')}`
          );
        }

        const driftRiskMult = stratObj?.driftState === 'WARNING' ? 0.5 : 1.0;
        const regimeRiskMult = sig.action === 'BUY' && sigRegime?.riskMultiplier ? sigRegime.riskMultiplier : 1.0;
        const combinedMult = Math.min(1.0, driftRiskMult * regimeRiskMult * catalystMult);
        const regimeAdjRiskCfg =
          sig.action === 'BUY' && combinedMult < 1.0
            ? {
                ...riskCfg,
                maxRiskPerTradePct: Number((Number(riskCfg.maxRiskPerTradePct || 0.5) * combinedMult).toFixed(3)),
              }
            : riskCfg;

        let candidateMaxCorrelation = 0;
        if (sig.action === 'BUY' && freshAccount.positions.length > 0) {
          try {
            const portIntel = await pythonEngine.call('portfolio_intelligence', {
              account: { totalEquity: freshAccount.totalEquity, cashBalance: freshAccount.cashBalance },
              positions: freshAccount.positions,
              riskConfig: regimeAdjRiskCfg,
              candidateSymbol: sig.symbol,
              externalBars: liveExternalBars,
            });
            const row = portIntel.correlationMatrix60D?.[sig.symbol] || {};
            for (const p of freshAccount.positions) {
              if (p.symbol !== sig.symbol) {
                candidateMaxCorrelation = Math.max(candidateMaxCorrelation, Math.abs(Number(row[p.symbol] || 0)));
              }
            }
          } catch {
            // Non-blocking fallback
          }
        }

        const riskCheck = await pythonEngine.call('risk_check', {
          order: {
            symbol: sig.symbol,
            side: sig.action,
            qty: sig.action === 'SELL' && existingPos ? existingPos.qty : 0, // 0 triggers risk-based sizing
            price: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            atrPct: sig.atrPct,
          },
          account: {
            totalEquity: freshAccount.totalEquity,
            cashBalance: freshAccount.cashBalance,
            dailyPnl: freshAccount.dailyPnl,
            peakEquity: freshAccount.peakEquity,
          },
          positions: freshAccount.positions,
          pendingOrders,
          riskConfig: regimeAdjRiskCfg,
          assetMeta: { sector: sig.sector, assetClass: sig.assetClass, atrPct: sig.atrPct },
          recentState: { consecutiveLosses, inCooldown, candidateMaxCorrelation },
        });

        const sigId = randomUUID();
        db.prepare(`
          INSERT INTO signals (id, symbol, strategy_id, strategy_name, action, confidence, price, stop_loss, take_profit, reasoning, risk_approved, risk_notes, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          sigId,
          sig.symbol,
          sig.strategyId,
          sig.strategyName,
          sig.action,
          sig.confidence,
          sig.price,
          sig.stopLoss,
          sig.takeProfit,
          sig.reason,
          riskCheck.approved ? 1 : 0,
          (riskCheck.violations || []).concat(riskCheck.warnings || []).join(' | '),
          new Date().toISOString()
        );

        if (!riskCheck.approved) {
          vetoedCount++;
          const detail = (riskCheck.violations || []).join('; ');
          db.prepare(`INSERT INTO risk_events (id, severity, rule_name, symbol, action_taken, details, created_at) VALUES (?, 'WARNING', 'PRE_TRADE_VETO', ?, 'ORDER_REJECTED', ?, ?)`)
            .run(randomUUID(), sig.symbol, detail, new Date().toISOString());
          addSystemLog('WARN', 'RiskEngine', `Vetoed ${sig.action} ${sig.symbol}`, detail);
          continue;
        }

        if (tradingCfg.paperAutoExecute && riskCheck.adjustedQty > 0 && ordersPlaced < 2) {
          const ctrl = getSystemControlState();
          if (sig.action === 'BUY' && (ctrl.newEntriesBlocked || ctrl.responseLevel === 'HARD_STOP')) {
            vetoedCount++;
            addSystemLog(
              'WARN',
              'RiskEngine',
              `Blocked new BUY ${sig.symbol} due to system state ${ctrl.responseLevel}`,
              ctrl.blockReason || 'New entries blocked'
            );
            continue;
          }

          // AI Brain Co-Pilot Pre-Trade Signal Gate (strictly risk-reducing: APPROVE / CAUTION / VETO)
          let aiReviewedQty = riskCheck.adjustedQty;
          let aiNote = '';
          if (sig.action === 'BUY') {
            const headlineRows = db
              .prepare(`SELECT headline FROM news_articles WHERE symbols_json LIKE ? OR published_at IS NOT NULL ORDER BY published_at DESC LIMIT 4`)
              .all(`%${sig.symbol}%`) as Array<{ headline: string }>;
            const aiReview = await aiBrain.evaluateSignal({
              symbol: sig.symbol,
              action: sig.action,
              strategyId: sig.strategyId,
              strategyName: sig.strategyName,
              price: sig.price,
              stopLoss: sig.stopLoss,
              takeProfit: sig.takeProfit,
              confidence: sig.confidence,
              reason: sig.reason,
              atrPct: sig.atrPct,
              sector: sig.sector,
              assetClass: sig.assetClass,
              regime: sigRegime
                ? { regime: sigRegime.regime, confidence: sigRegime.confidence, riskEnvironment: sigRegime.riskEnvironment }
                : undefined,
              catalystTitles: (catalystCheck.events || []).map((e: any) => e.title),
              accountSummary: {
                totalEquity: freshAccount.totalEquity,
                cashBalance: freshAccount.cashBalance,
                drawdownPct: freshAccount.drawdownPct,
                openPositions: freshAccount.positions.length,
              },
              recentHeadlines: headlineRows.map((h) => h.headline),
            });
            if (aiReview.used) {
              aiNote = ` | AI Brain ${aiReview.verdict} (${aiReview.confidencePct}%): ${aiReview.thesis}`;
              db.prepare(`UPDATE signals SET risk_notes = CASE WHEN risk_notes = '' THEN ? ELSE risk_notes || ' | ' || ? END WHERE id = ?`)
                .run(`AI ${aiReview.verdict} (${aiReview.confidencePct}%): ${aiReview.thesis}`, `AI ${aiReview.verdict} (${aiReview.confidencePct}%): ${aiReview.thesis}`, sigId);

              if (aiReview.verdict === 'VETO') {
                vetoedCount++;
                db.prepare(`UPDATE signals SET risk_approved = 0 WHERE id = ?`).run(sigId);
                addSystemLog('WARN', 'AIBrain', `Vetoed BUY ${sig.symbol} (${aiReview.confidencePct}% conf)`, aiReview.thesis);
                continue;
              }
              if (aiReview.verdict === 'CAUTION' && aiReview.sizeMultiplier < 1) {
                aiReviewedQty = Number((riskCheck.adjustedQty * aiReview.sizeMultiplier).toFixed(4));
                if (sig.assetClass !== 'crypto') aiReviewedQty = Math.max(1, Math.floor(aiReviewedQty));
                addSystemLog('INFO', 'AIBrain', `Scaled BUY ${sig.symbol} size by ${aiReview.sizeMultiplier}x`, aiReview.thesis);
              }
            }
          }

          this.setState('ORDER_PENDING', `Simulating execution & submitting paper ${sig.action} ${aiReviewedQty} ${sig.symbol}...`);
          const clientOrdId = `bot_${sig.strategyId}_${sig.symbol}_${Math.floor(Date.now() / 60000)}`;
          const simExec = await pythonEngine.call('simulate_execution', {
            order: {
              symbol: sig.symbol,
              side: sig.action,
              orderType: 'MARKET',
              qty: aiReviewedQty,
              signalPrice: sig.price,
            },
            market: { price: sig.price, volume: sig.indicators?.volume || 2_500_000, assetClass: sig.assetClass },
            config: { feeBps: tradingCfg.feeBps ?? 5, slippageBps: tradingCfg.slippageBps ?? 5 },
          });

          const execSimId = randomUUID();
          db.prepare(`
            INSERT INTO execution_simulations (
              id, order_id, client_order_id, symbol, side, order_type, requested_qty, filled_qty,
              signal_price, order_price, fill_price, spread_cost, slippage_cost, impact_cost, fee,
              total_friction_bps, latency_ms, status, rejection_reason, created_at
            ) VALUES (?, NULL, ?, ?, ?, 'MARKET', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            execSimId,
            clientOrdId,
            sig.symbol,
            sig.action,
            simExec.requestedQty,
            simExec.filledQty,
            simExec.signalPrice,
            simExec.orderPrice,
            simExec.fillPrice,
            simExec.spreadCost,
            simExec.slippageCost,
            simExec.impactCost,
            simExec.fee,
            simExec.totalFrictionBps,
            simExec.latencyMs,
            simExec.status,
            simExec.rejectionReason || null,
            new Date().toISOString()
          );

          if (simExec.status === 'REJECTED' || simExec.filledQty <= 0) {
            vetoedCount++;
            addSystemLog('WARN', 'ExecutionSim', `Execution rejected ${sig.action} ${sig.symbol}`, simExec.rejectionReason || '');
            continue;
          }

          const fillRes = executePaperOrderTx({
            clientOrderId: clientOrdId,
            symbol: sig.symbol,
            side: sig.action,
            orderType: 'MARKET',
            qty: simExec.filledQty,
            marketPrice: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            assetClass: sig.assetClass,
            sector: sig.sector,
            source: 'bot_auto',
            reasoning: `${sig.reason} | Risk-sized ${riskCheck.riskPct}% equity · Exec ${simExec.status} (${simExec.totalFrictionBps}bps friction, ${simExec.latencyMs}ms)${aiNote}`,
            riskResult: riskCheck,
            feeBps: tradingCfg.feeBps,
            slippageBps: Math.max(Number(tradingCfg.slippageBps ?? 5), Number(simExec.totalFrictionBps || 5) - Number(tradingCfg.feeBps ?? 5)),
          });

          if (!fillRes.duplicate) {
            const filledAt = 'fillPrice' in fillRes && fillRes.fillPrice ? fillRes.fillPrice : simExec.fillPrice;
            ordersPlaced++;
            this.setState('POSITION_OPEN', `Filled ${sig.action} ${simExec.filledQty} ${sig.symbol} @ $${filledAt}`, {
              tradeCountInc: true,
            });
            addSystemLog('INFO', 'PaperEngine', `Auto-filled ${sig.action} ${simExec.filledQty} ${sig.symbol}`, sig.reason);
            await dispatchNotification({
              severity: 'info',
              title: `Bot ${sig.action}: ${sig.symbol}`,
              message: `${simExec.filledQty} @ $${filledAt} (${sig.strategyName})`,
              symbol: sig.symbol,
            });
          }
        }
      }

      // Evaluate Strategy Health & Drift across enabled strategies
      const curAcct = getPaperAccountSummary();
      for (const st of strategies) {
        const stTrades = db
          .prepare(`SELECT pnl, pnl_pct as pnlPct, exit_date as exitDate FROM trades WHERE account_id = 'paper_primary' AND strategy_id = ? ORDER BY exit_date ASC`)
          .all(st.id) as any[];
        const latestVal = db
          .prepare(`SELECT summary_json FROM strategy_validation_runs WHERE strategy_id = ? ORDER BY created_at DESC LIMIT 1`)
          .get(st.id) as any;
        const valBaseline = latestVal ? JSON.parse(latestVal.summary_json || '{}').outOfSample : undefined;
        const driftRes = await pythonEngine.call('evaluate_strategy_drift', {
          strategy: { id: st.id, name: st.name },
          trades: stTrades,
          validationBaseline: valBaseline,
          accountEquity: curAcct.totalEquity,
        });
        const nowDrift = new Date().toISOString();
        db.prepare(`
          INSERT INTO strategy_health_snapshots (
            id, strategy_id, strategy_name, health_state, sample_trades, rolling_sharpe, rolling_sortino,
            rolling_win_rate_pct, rolling_profit_factor, rolling_expectancy, rolling_drawdown_pct,
            baseline_win_rate_pct, baseline_sharpe, drift_score, reasons_json, computed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          randomUUID(),
          st.id,
          st.name,
          driftRes.healthState,
          driftRes.sampleTrades,
          driftRes.rollingMetrics.sharpe,
          driftRes.rollingMetrics.sortino,
          driftRes.rollingMetrics.winRatePct,
          driftRes.rollingMetrics.profitFactor,
          driftRes.rollingMetrics.expectancy,
          driftRes.rollingMetrics.drawdownPct,
          driftRes.baseline?.winRatePct ?? null,
          driftRes.baseline?.sharpeRatio ?? null,
          driftRes.driftScore,
          JSON.stringify(driftRes.reasons || []),
          nowDrift
        );
        db.prepare(`UPDATE strategies SET drift_state = ?, revalidation_required = ? WHERE id = ?`)
          .run(driftRes.healthState, driftRes.requiresRevalidation ? 1 : 0, st.id);
        if (driftRes.healthState !== st.driftState && (driftRes.healthState === 'DEGRADED' || driftRes.healthState === 'SUSPENDED')) {
          db.prepare(`
            INSERT INTO strategy_drift_events (id, strategy_id, strategy_name, previous_state, new_state, severity, details, requires_revalidation, resolved, created_at)
            VALUES (?, ?, ?, ?, ?, 'CRITICAL', ?, 1, 0, ?)
          `).run(randomUUID(), st.id, st.name, st.driftState, driftRes.healthState, (driftRes.reasons || []).join('; '), nowDrift);
          recordRiskEventV2({
            category: 'STRATEGY_DEGRADATION',
            severity: 'CRITICAL',
            ruleName: 'STRATEGY_DRIFT_GUARD',
            affectedEntity: st.name,
            actionTaken: 'ENTRIES_LOCKED_REVALIDATION_REQUIRED',
            details: `${st.name} transitioned ${st.driftState} -> ${driftRes.healthState}: ${(driftRes.reasons || []).join('; ')}`,
            responseLevel: 'CAUTION',
          });
        }
      }

      // Evaluate User Alerts
      await this.evaluateAlerts(scanRes.items || [], getPaperAccountSummary());

      const finishedAt = new Date().toISOString();
      const nextScanAt = this.timer ? new Date(Date.now() + intervalSec * 1000).toISOString() : null;

      db.prepare(`
        INSERT INTO bot_runs (id, started_at, finished_at, status, scanned_count, signals_count, orders_placed, vetoed_count, summary)
        VALUES (?, ?, ?, 'COMPLETED', ?, ?, ?, ?, ?)
      `).run(
        runId,
        startedAt,
        finishedAt,
        scannedCount,
        signalsCount,
        ordersPlaced,
        vetoedCount,
        `Scanned ${scannedCount} assets, ${signalsCount} signals, ${ordersPlaced} paper fills, ${vetoedCount} risk vetoes.`
      );

      // Update today's snapshot
      const postAcct = getPaperAccountSummary();
      const todayKey = new Date().toISOString().slice(0, 10);
      db.prepare(`
        INSERT INTO portfolio_snapshots (id, account_id, date, equity, cash, daily_pnl, is_simulated)
        VALUES (?, 'paper_primary', ?, ?, ?, ?, 1)
        ON CONFLICT(account_id, date) DO UPDATE SET equity = excluded.equity, cash = excluded.cash, daily_pnl = excluded.daily_pnl
      `).run(`snap_${todayKey}`, todayKey, postAcct.totalEquity, postAcct.cashBalance, postAcct.dailyPnl);

      if (this.timer) {
        this.setState(
          postAcct.positions.length > 0 ? 'MANAGING_POSITION' : 'SCANNING',
          `Last scan complete (${signalsCount} signals, ${ordersPlaced} fills, ${vetoedCount} vetoes). Waiting for next cycle.`,
          { lastScanAt: finishedAt, nextScanAt }
        );
      } else {
        this.setState('STOPPED', `Manual scan complete (${signalsCount} signals, ${ordersPlaced} fills).`, {
          lastScanAt: finishedAt,
          nextScanAt: null,
        });
      }

      this.broadcaster('market:update', {
        account: postAcct,
        scanSummary: { scannedCount, signalsCount, ordersPlaced, vetoedCount, timestamp: finishedAt },
      });
    } catch (err: any) {
      addSystemLog('ERROR', 'BotEngine', 'Bot cycle encountered error', err.message);
      this.setState('ERROR', `Error: ${err.message}`, { errorCountInc: true });
    } finally {
      this.isCycleRunning = false;
    }
  }

  private async evaluateAlerts(scanItems: any[], account: any) {
    const alerts = db.prepare(`SELECT * FROM alerts WHERE enabled = 1`).all() as any[];
    const bySymbol = new Map<string, any>();
    for (const item of scanItems) bySymbol.set(item.symbol, item);

    const nowMs = Date.now();
    for (const al of alerts) {
      // Throttle repeat alerts to once every 15 minutes
      if (al.last_triggered_at && nowMs - new Date(al.last_triggered_at).getTime() < 15 * 60000) {
        continue;
      }

      let triggered = false;
      let msg = '';
      const asset = al.symbol ? bySymbol.get(al.symbol) : null;

      if (al.condition_type === 'price_level' && asset) {
        triggered = al.operator === '>=' ? asset.lastPrice >= al.threshold : asset.lastPrice <= al.threshold;
        msg = `${al.symbol} price $${asset.lastPrice.toFixed(2)} crossed ${al.operator} $${al.threshold}`;
      } else if (al.condition_type === 'pct_move' && asset) {
        triggered = Math.abs(asset.dailyChangePct) >= al.threshold;
        msg = `${al.symbol} moved ${asset.dailyChangePct >= 0 ? '+' : ''}${asset.dailyChangePct}% today`;
      } else if (al.condition_type === 'rsi_level' && asset) {
        triggered = al.operator === '<=' ? asset.rsi14 <= al.threshold : asset.rsi14 >= al.threshold;
        msg = `${al.symbol} RSI(14) at ${asset.rsi14} (${al.operator} ${al.threshold})`;
      } else if (al.condition_type === 'breakout' && asset) {
        triggered = Boolean(asset.isBreakout);
        msg = `${al.symbol} triggered 20-day volume breakout at $${asset.lastPrice.toFixed(2)}`;
      } else if (al.condition_type === 'portfolio_drawdown') {
        triggered = account.drawdownPct >= al.threshold;
        msg = `Portfolio drawdown reached ${account.drawdownPct.toFixed(2)}% (alert threshold ${al.threshold}%)`;
      }

      if (triggered) {
        db.prepare(`UPDATE alerts SET last_triggered_at = ? WHERE id = ?`).run(new Date().toISOString(), al.id);
        await dispatchNotification({
          alertId: al.id,
          severity: al.condition_type === 'portfolio_drawdown' ? 'warning' : 'info',
          title: `Alert: ${al.name}`,
          message: msg,
          symbol: al.symbol,
          sendTelegram: Boolean(al.channel_telegram),
          sendEmailWebhook: Boolean(al.channel_email),
        });
      }
    }
  }
}

export const botEngine = new AutomatedBotEngine();
