import { db, addSystemLog } from './db';
import { DEFAULT_MIN_REAL_BARS, marketData, type RealDataReadiness } from './providers/marketData';
import { pythonEngine } from './pythonBridge';
import { retrainMetaModelIfReady } from './metaLabeling';
import { registerChallenger } from './challengerManager';
import { maybeRunWeeklyPerformanceReview } from './learningAnalytics';

export const DEFAULT_TRAIN_SYMBOLS = ['SPY', 'NVDA', 'AAPL', 'MSFT'];
const AUTO_TRAIN_INTERVAL_MS = 60 * 60_000; // Hourly scheduled check when live bars are ready

export interface AutoTrainerStatus {
  status: 'PAUSED_NO_LIVE_DATA' | 'READY' | 'RUNNING' | 'COMPLETED';
  paused: boolean;
  reason: string;
  minBarsRequired: number;
  epochsCompleted: number;
  promotionsCount: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  readiness: RealDataReadiness;
  updatedAt: string;
}

class AutoTrainerCoordinator {
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private lastPausedLogAt = 0;

  private updateRuntimeRow(fields: {
    status: string;
    paused: boolean;
    reason: string;
    minBarsRequired: number;
    epochsDelta?: number;
    promotionsDelta?: number;
    lastRunAt?: string | null;
    nextRunAt?: string | null;
    details?: Record<string, any>;
  }) {
    const now = new Date().toISOString();
    try {
      const prev = db.prepare(`SELECT * FROM trainer_runtime_state WHERE id = 'primary'`).get() as any;
      const epochs = Number(prev?.epochs_completed || 0) + Number(fields.epochsDelta || 0);
      const promos = Number(prev?.promotions_count || 0) + Number(fields.promotionsDelta || 0);
      db.prepare(`
        INSERT INTO trainer_runtime_state (
          id, status, paused, reason, min_bars_required, epochs_completed, promotions_count,
          last_run_at, next_run_at, details_json, updated_at
        ) VALUES ('primary', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          paused = excluded.paused,
          reason = excluded.reason,
          min_bars_required = excluded.min_bars_required,
          epochs_completed = excluded.epochs_completed,
          promotions_count = excluded.promotions_count,
          last_run_at = COALESCE(excluded.last_run_at, trainer_runtime_state.last_run_at),
          next_run_at = excluded.next_run_at,
          details_json = excluded.details_json,
          updated_at = excluded.updated_at
      `).run(
        fields.status,
        fields.paused ? 1 : 0,
        fields.reason,
        fields.minBarsRequired,
        epochs,
        promos,
        fields.lastRunAt ?? prev?.last_run_at ?? null,
        fields.nextRunAt ?? prev?.next_run_at ?? null,
        JSON.stringify(fields.details || {}),
        now
      );
    } catch {
      // Table might not exist during isolated early tests
    }
  }

  public getStatus(minBarsRequired = DEFAULT_MIN_REAL_BARS): AutoTrainerStatus {
    const readiness = marketData.getRealDataReadiness(DEFAULT_TRAIN_SYMBOLS, '1D', minBarsRequired);
    let row: any = null;
    try {
      row = db.prepare(`SELECT * FROM trainer_runtime_state WHERE id = 'primary'`).get();
    } catch {
      row = null;
    }

    const paused = readiness.paused;
    const status: AutoTrainerStatus['status'] = this.isRunning
      ? 'RUNNING'
      : paused
      ? 'PAUSED_NO_LIVE_DATA'
      : (row?.status === 'COMPLETED' ? 'COMPLETED' : 'READY');

    return {
      status,
      paused,
      reason: paused ? readiness.reason : row?.reason || 'Live market history ready for walk-forward training.',
      minBarsRequired: readiness.minBarsRequired,
      epochsCompleted: Number(row?.epochs_completed || 0),
      promotionsCount: Number(row?.promotions_count || 0),
      lastRunAt: row?.last_run_at || null,
      nextRunAt: row?.next_run_at || null,
      readiness,
      updatedAt: row?.updated_at || new Date().toISOString(),
    };
  }

  public logPausedIfNeeded(reason: string) {
    const now = Date.now();
    if (now - this.lastPausedLogAt > 5 * 60_000) {
      this.lastPausedLogAt = now;
      addSystemLog('WARN', 'AutoTrainer', 'Training paused: no live data', reason);
    }
  }

  public async runEpochIfReady(options?: {
    strategyId?: string;
    minBarsRequired?: number;
    symbols?: string[];
  }): Promise<{
    ok: boolean;
    paused: boolean;
    status: string;
    reason: string;
    result?: any;
    readiness: RealDataReadiness;
  }> {
    const minBars = Math.max(60, Number(options?.minBarsRequired ?? DEFAULT_MIN_REAL_BARS));
    const symbols = options?.symbols?.length ? options.symbols : DEFAULT_TRAIN_SYMBOLS;
    const readiness = marketData.getRealDataReadiness(symbols, '1D', minBars);

    if (!readiness.ready) {
      this.updateRuntimeRow({
        status: 'PAUSED_NO_LIVE_DATA',
        paused: true,
        reason: readiness.reason,
        minBarsRequired: minBars,
        nextRunAt: new Date(Date.now() + AUTO_TRAIN_INTERVAL_MS).toISOString(),
        details: { symbolsReady: readiness.symbolsReady, symbolsTotal: readiness.symbolsTotal },
      });
      this.logPausedIfNeeded(readiness.reason);
      return {
        ok: true,
        paused: true,
        status: 'PAUSED_NO_LIVE_DATA',
        reason: readiness.reason,
        readiness,
      };
    }

    if (this.isRunning) {
      return {
        ok: true,
        paused: false,
        status: 'RUNNING',
        reason: 'Training epoch already in progress.',
        readiness,
      };
    }

    this.isRunning = true;
    try {
      // Read ONLY stored real bars from SQLite `market_bars` (never simulated fallback)
      const externalBars = marketData.getStoredRealBarsBatch(symbols, '1D', Math.max(400, minBars + 100));
      const allStrategies = db
        .prepare(`SELECT * FROM strategies WHERE enabled = 1 ORDER BY id ASC`)
        .all() as any[];
      const targetStrat = options?.strategyId
        ? allStrategies.find((s) => s.id === options.strategyId) || allStrategies[0]
        : allStrategies[0];

      if (!targetStrat) {
        this.updateRuntimeRow({
          status: 'READY',
          paused: false,
          reason: 'No enabled strategy found for training.',
          minBarsRequired: minBars,
        });
        return { ok: false, paused: false, status: 'NO_STRATEGY', reason: 'No enabled strategy found.', readiness };
      }

      const row = db.prepare(`SELECT epochs_completed FROM trainer_runtime_state WHERE id = 'primary'`).get() as any;
      const nextEpochNum = Number(row?.epochs_completed || 0) + 1;
      const usedHoldoutRows = db.prepare(`SELECT window_key FROM holdout_windows_used`).all() as Array<{ window_key: string }>;
      const usedHoldoutKeys = usedHoldoutRows.map((r) => r.window_key);
      const stratParams = JSON.parse(targetStrat.parameters_json || '{}');

      const epochRes = await pythonEngine.call<any>('train_epoch', {
        epochNum: nextEpochNum,
        strategy: {
          id: targetStrat.id,
          key: targetStrat.key,
          name: targetStrat.name,
          version: targetStrat.version,
          timeframe: targetStrat.timeframe || '1D',
          parameters: stratParams,
          revalidationRequired: Boolean(targetStrat.revalidation_required),
        },
        symbols,
        periodDays: Math.min(360, minBars),
        minRealBars: minBars,
        externalBars,
        usedHoldoutKeys,
      });

      if (epochRes.paused) {
        this.updateRuntimeRow({
          status: epochRes.status || 'PAUSED_NO_LIVE_DATA',
          paused: true,
          reason: epochRes.reason || 'Training paused: no live data',
          minBarsRequired: minBars,
          lastRunAt: new Date().toISOString(),
          nextRunAt: new Date(Date.now() + AUTO_TRAIN_INTERVAL_MS).toISOString(),
        });
        this.logPausedIfNeeded(epochRes.reason || 'Training paused: no live data');
        return {
          ok: true,
          paused: true,
          status: epochRes.status || 'PAUSED_NO_LIVE_DATA',
          reason: epochRes.reason || 'Training paused: no live data',
          result: epochRes,
          readiness,
        };
      }

      // Record single-use holdout consumption if a new window was evaluated
      if (epochRes.holdoutWindowKey && epochRes.status === 'COMPLETED') {
        const parts = String(epochRes.holdoutWindowKey).split(':');
        db.prepare(`
          INSERT OR IGNORE INTO holdout_windows_used (window_key, strategy_id, timeframe, start_ts, end_ts, used_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          epochRes.holdoutWindowKey,
          targetStrat.id,
          targetStrat.timeframe || '1D',
          parts[2] || '',
          parts[3] || '',
          new Date().toISOString()
        );
      }

      let challengerRecord: any = null;
      if (epochRes.shouldPromote) {
        challengerRecord = registerChallenger({
          strategyId: targetStrat.id,
          strategyName: targetStrat.name,
          incumbentVersion: Number(targetStrat.version || 1),
          candidateLabel: String(epochRes.candidateLabel || `Epoch #${nextEpochNum}`),
          candidateParams: epochRes.candidateParameters || stratParams,
          incumbentParams: epochRes.incumbentParameters || stratParams,
          holdoutWindowKey: epochRes.holdoutWindowKey,
          validationSummary: epochRes.validationSummary || {},
        });
      }

      const metaOutcome = await retrainMetaModelIfReady().catch((err) => ({
        ok: false,
        mode: 'SHADOW_COLLECTING' as const,
        labelledSamples: 0,
        minSamplesRequired: 200,
        reason: err?.message || 'Meta-model check skipped',
      }));

      const now = new Date().toISOString();
      this.updateRuntimeRow({
        status: 'COMPLETED',
        paused: false,
        reason: epochRes.notes || 'Training epoch completed on live stored market bars.',
        minBarsRequired: minBars,
        epochsDelta: 1,
        promotionsDelta: epochRes.shouldPromote ? 1 : 0,
        lastRunAt: now,
        nextRunAt: new Date(Date.now() + AUTO_TRAIN_INTERVAL_MS).toISOString(),
        details: {
          lastStrategyId: targetStrat.id,
          verdict: epochRes.verdict,
          shouldPromote: epochRes.shouldPromote,
          challengerId: challengerRecord?.id || null,
          candidateScore: epochRes.candidateScore,
          incumbentScore: epochRes.incumbentScore,
          candidatesEvaluated: epochRes.candidatesEvaluated || 0,
          deflatedSharpe: epochRes.deflatedSharpe?.deflatedSharpe ?? null,
          metaMode: metaOutcome.mode,
          metaLabelledSamples: metaOutcome.labelledSamples,
        },
      });

      addSystemLog(
        'INFO',
        'AutoTrainer',
        `Epoch #${nextEpochNum} completed on live bars (${targetStrat.name})`,
        `${epochRes.notes || ''} · Meta-model: ${metaOutcome.mode} (${metaOutcome.labelledSamples} labelled)`
      );

      maybeRunWeeklyPerformanceReview();

      return {
        ok: true,
        paused: false,
        status: 'COMPLETED',
        reason: epochRes.notes || 'Epoch completed.',
        result: { ...epochRes, challenger: challengerRecord, metaOutcome },
        readiness,
      };
    } catch (err: any) {
      const msg = err?.message || 'AutoTrainer error';
      addSystemLog('WARN', 'AutoTrainer', 'Training epoch encountered error', msg);
      return {
        ok: false,
        paused: false,
        status: 'ERROR',
        reason: msg,
        readiness,
      };
    } finally {
      this.isRunning = false;
    }
  }

  public startScheduler() {
    if (this.timer) clearInterval(this.timer);
    // Run initial readiness check so state & logs immediately reflect real-data pause if applicable
    const status = this.getStatus();
    this.updateRuntimeRow({
      status: status.paused ? 'PAUSED_NO_LIVE_DATA' : 'READY',
      paused: status.paused,
      reason: status.reason,
      minBarsRequired: status.minBarsRequired,
      nextRunAt: new Date(Date.now() + AUTO_TRAIN_INTERVAL_MS).toISOString(),
    });
    if (status.paused) {
      this.logPausedIfNeeded(status.reason);
    }

    maybeRunWeeklyPerformanceReview();

    this.timer = setInterval(() => {
      maybeRunWeeklyPerformanceReview();
      void this.runEpochIfReady();
    }, AUTO_TRAIN_INTERVAL_MS);
    this.timer.unref?.();
  }

  public stopScheduler() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export const autoTrainer = new AutoTrainerCoordinator();
