import { randomUUID } from 'crypto';
import { addAuditLog, addSystemLog, db } from './db';
import { botEngine } from './botEngine';
import { marketData } from './providers/marketData';
import { dispatchNotification } from './providers/notifications';
import { pythonEngine } from './pythonBridge';
import { getSystemControlState } from './recovery';
import { aiBrain } from './aiBrain';

type TrainingBroadcastFn = (event: string, payload: any) => void;

export interface StartTrainingOptions {
  durationDays?: number;
  intervalMinutes?: number;
  autoPromote?: boolean;
  runPaperBot?: boolean;
}

class AutonomousTrainingEngine {
  private epochTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private isEpochRunning = false;
  private broadcaster: TrainingBroadcastFn = () => {};

  public setBroadcaster(fn: TrainingBroadcastFn) {
    this.broadcaster = fn;
  }

  public getStatus() {
    const session = db
      .prepare(`SELECT * FROM training_sessions ORDER BY started_at DESC LIMIT 1`)
      .get() as any;

    if (!session) {
      return {
        session: null,
        iterations: [],
        isEpochRunning: this.isEpochRunning,
      };
    }

    const nowMs = Date.now();
    const startMs = new Date(session.started_at).getTime();
    const targetEndMs = new Date(session.target_end_at).getTime();
    const totalMs = Math.max(1, targetEndMs - startMs);
    const elapsedMs = Math.max(0, Math.min(totalMs, nowMs - startMs));
    const remainingMs = session.status === 'RUNNING' ? Math.max(0, targetEndMs - nowMs) : 0;
    const progressPct =
      session.status === 'COMPLETED'
        ? 100
        : Number(Math.min(100, Math.max(0, (elapsedMs / totalMs) * 100)).toFixed(2));

    const botCyclesRow = db
      .prepare(`SELECT COUNT(*) as c FROM bot_runs WHERE started_at >= ?`)
      .get(session.started_at) as { c: number } | undefined;

    const iterations = db
      .prepare(`SELECT * FROM training_iterations WHERE session_id = ? ORDER BY epoch_num DESC LIMIT 30`)
      .all(session.id)
      .map((it: any) => ({
        id: it.id,
        epochNum: it.epoch_num,
        strategyId: it.strategy_id,
        strategyName: it.strategy_name,
        strategyKey: it.strategy_key,
        previousVersion: it.previous_version,
        newVersion: it.new_version,
        regimeContext: it.regime_context,
        incumbentScore: it.incumbent_score,
        candidateScore: it.candidate_score,
        incumbentOosSharpe: it.incumbent_oos_sharpe,
        candidateOosSharpe: it.candidate_oos_sharpe,
        candidateOosReturnPct: it.candidate_oos_return_pct,
        candidateOosDrawdownPct: it.candidate_oos_drawdown_pct,
        verdict: it.verdict,
        promoted: Boolean(it.promoted),
        candidateParams: JSON.parse(it.candidate_params_json || '{}'),
        incumbentParams: JSON.parse(it.incumbent_params_json || '{}'),
        notes: it.notes,
        createdAt: it.created_at,
      }));

    return {
      session: {
        id: session.id,
        status: session.status,
        durationDays: session.duration_days,
        intervalMinutes: session.interval_minutes,
        autoPromote: Boolean(session.auto_promote),
        runPaperBot: Boolean(session.run_paper_bot),
        startedAt: session.started_at,
        targetEndAt: session.target_end_at,
        lastEpochAt: session.last_epoch_at,
        nextEpochAt: session.next_epoch_at,
        epochsCompleted: session.epochs_completed,
        promotionsCount: session.promotions_count,
        botCyclesCompleted: botCyclesRow?.c || 0,
        elapsedMs,
        remainingMs,
        progressPct,
        summary: session.summary,
        updatedAt: session.updated_at,
      },
      iterations,
      isEpochRunning: this.isEpochRunning,
    };
  }

  private emitUpdate() {
    this.broadcaster('training:update', this.getStatus());
  }

  public clearTimersOnly() {
    if (this.epochTimer) {
      clearInterval(this.epochTimer);
      this.epochTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private armTimers(sessionId: string, intervalMinutes: number) {
    this.clearTimersOnly();
    const intervalMs = Math.max(30_000, Math.round(intervalMinutes * 60_000));
    this.epochTimer = setInterval(() => {
      void this.runEpoch(sessionId);
    }, intervalMs);
    this.watchdogTimer = setInterval(() => {
      this.checkDeadlineAndSafety(sessionId);
    }, 30_000);
  }

  private checkDeadlineAndSafety(sessionId: string): boolean {
    const row = db.prepare(`SELECT * FROM training_sessions WHERE id = ?`).get(sessionId) as any;
    if (!row || row.status !== 'RUNNING') {
      this.clearTimersOnly();
      return false;
    }

    const botRow = db.prepare(`SELECT kill_switch_active FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (botRow?.kill_switch_active) {
      this.pauseForKillSwitch();
      return false;
    }

    if (Date.now() >= new Date(row.target_end_at).getTime()) {
      const now = new Date().toISOString();
      db.prepare(`
        UPDATE training_sessions
        SET status = 'COMPLETED', next_epoch_at = NULL,
            summary = ?, updated_at = ?
        WHERE id = ?
      `).run(
        `Completed ${row.duration_days}-day autonomous self-training (${row.epochs_completed} epochs, ${row.promotions_count} promoted strategy upgrades).`,
        now,
        row.id
      );
      this.clearTimersOnly();
      addSystemLog(
        'INFO',
        'AutoTrainer',
        `${row.duration_days}-day autonomous training completed`,
        `Epochs: ${row.epochs_completed}, Promotions: ${row.promotions_count}`
      );
      addAuditLog('system', 'AUTO_TRAIN_COMPLETE', row.id, `${row.epochs_completed} epochs, ${row.promotions_count} promotions`);
      void dispatchNotification({
        severity: 'success',
        title: `${row.duration_days}-Day Self-Training Complete`,
        message: `Completed ${row.epochs_completed} walk-forward epochs with ${row.promotions_count} strategy upgrades.`,
      });
      this.emitUpdate();
      return false;
    }

    return true;
  }

  public start(opts: StartTrainingOptions = {}) {
    const botRow = db.prepare(`SELECT kill_switch_active FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (botRow?.kill_switch_active) {
      throw new Error('Emergency Kill Switch is active. Start the Paper Bot to clear the kill switch before starting autonomous training.');
    }

    const durationDays = Math.min(30, Math.max(0.01, Number(opts.durationDays ?? 7)));
    const intervalMinutes = Math.min(120, Math.max(0.5, Number(opts.intervalMinutes ?? 5)));
    const autoPromote = opts.autoPromote !== false;
    const runPaperBot = opts.runPaperBot !== false;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const targetEndIso = new Date(nowMs + durationDays * 86_400_000).toISOString();
    const nextEpochIso = new Date(nowMs + Math.round(intervalMinutes * 60_000)).toISOString();
    const id = `train_${randomUUID().slice(0, 12)}`;

    db.prepare(`
      UPDATE training_sessions
      SET status = 'STOPPED', next_epoch_at = NULL, updated_at = ?
      WHERE status IN ('RUNNING', 'PAUSED')
    `).run(nowIso);

    db.prepare(`
      INSERT INTO training_sessions (
        id, status, duration_days, interval_minutes, auto_promote, run_paper_bot,
        started_at, target_end_at, next_epoch_at, epochs_completed, promotions_count,
        current_strategy_index, summary, updated_at
      ) VALUES (?, 'RUNNING', ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)
    `).run(
      id,
      durationDays,
      intervalMinutes,
      autoPromote ? 1 : 0,
      runPaperBot ? 1 : 0,
      nowIso,
      targetEndIso,
      nextEpochIso,
      `Started ${durationDays}-day continuous autonomous self-training (every ${intervalMinutes}m).`,
      nowIso
    );

    if (runPaperBot) {
      const botState = botEngine.getState();
      if (['STOPPED', 'OFFLINE', 'PAUSED', 'ERROR'].includes(botState.status)) {
        botEngine.start();
      }
    }

    this.armTimers(id, intervalMinutes);
    addSystemLog(
      'INFO',
      'AutoTrainer',
      `Started ${durationDays}-day non-stop autonomous training`,
      `Interval: ${intervalMinutes}m · AutoPromote: ${autoPromote} · PaperBot: ${runPaperBot}`
    );
    addAuditLog('user', 'AUTO_TRAIN_START', id, `durationDays=${durationDays}, intervalMin=${intervalMinutes}`);

    // Kick off first epoch asynchronously right away
    void this.runEpoch(id);
    this.emitUpdate();
    return this.getStatus();
  }

  public pause() {
    const row = db
      .prepare(`SELECT * FROM training_sessions WHERE status = 'RUNNING' ORDER BY started_at DESC LIMIT 1`)
      .get() as any;
    if (!row) return this.getStatus();

    this.clearTimersOnly();
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE training_sessions
      SET status = 'PAUSED', next_epoch_at = NULL, summary = 'Paused by operator — progress and deadline preserved.', updated_at = ?
      WHERE id = ?
    `).run(now, row.id);
    addSystemLog('INFO', 'AutoTrainer', 'Autonomous training paused by user');
    this.emitUpdate();
    return this.getStatus();
  }

  public resume() {
    const row = db
      .prepare(`SELECT * FROM training_sessions WHERE status = 'PAUSED' ORDER BY started_at DESC LIMIT 1`)
      .get() as any;
    if (!row) throw new Error('No paused autonomous training session found.');

    const botRow = db.prepare(`SELECT kill_switch_active FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (botRow?.kill_switch_active) {
      throw new Error('Cannot resume while Emergency Kill Switch is active.');
    }

    if (Date.now() >= new Date(row.target_end_at).getTime()) {
      const now = new Date().toISOString();
      db.prepare(`
        UPDATE training_sessions SET status = 'COMPLETED', next_epoch_at = NULL, updated_at = ? WHERE id = ?
      `).run(now, row.id);
      this.emitUpdate();
      return this.getStatus();
    }

    const now = new Date().toISOString();
    const nextIso = new Date(Date.now() + Math.round(row.interval_minutes * 60_000)).toISOString();
    db.prepare(`
      UPDATE training_sessions
      SET status = 'RUNNING', next_epoch_at = ?, summary = 'Resumed continuous self-training loop.', updated_at = ?
      WHERE id = ?
    `).run(nextIso, now, row.id);

    if (row.run_paper_bot) {
      const botState = botEngine.getState();
      if (['STOPPED', 'OFFLINE', 'PAUSED', 'ERROR'].includes(botState.status)) {
        botEngine.start();
      }
    }

    this.armTimers(row.id, row.interval_minutes);
    addSystemLog('INFO', 'AutoTrainer', 'Autonomous training resumed');
    void this.runEpoch(row.id);
    this.emitUpdate();
    return this.getStatus();
  }

  public stop() {
    this.clearTimersOnly();
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE training_sessions
      SET status = 'STOPPED', next_epoch_at = NULL, summary = 'Stopped cleanly by operator.', updated_at = ?
      WHERE status IN ('RUNNING', 'PAUSED')
    `).run(now);
    addSystemLog('INFO', 'AutoTrainer', 'Autonomous training stopped');
    this.emitUpdate();
    return this.getStatus();
  }

  public pauseForKillSwitch() {
    this.clearTimersOnly();
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE training_sessions
      SET status = 'PAUSED', next_epoch_at = NULL, summary = 'Halted automatically by Emergency Kill Switch.', updated_at = ?
      WHERE status = 'RUNNING'
    `).run(now);
    this.emitUpdate();
  }

  public async resumeOnBoot() {
    const row = db
      .prepare(`SELECT * FROM training_sessions WHERE status = 'RUNNING' ORDER BY started_at DESC LIMIT 1`)
      .get() as any;
    if (!row) return;

    const botRow = db.prepare(`SELECT kill_switch_active FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (botRow?.kill_switch_active) {
      this.pauseForKillSwitch();
      return;
    }

    if (Date.now() >= new Date(row.target_end_at).getTime()) {
      this.checkDeadlineAndSafety(row.id);
      return;
    }

    const nextEpochMs = row.next_epoch_at ? new Date(row.next_epoch_at).getTime() : 0;
    this.armTimers(row.id, row.interval_minutes);
    if (row.run_paper_bot) {
      const botState = botEngine.getState();
      if (['STOPPED', 'OFFLINE', 'PAUSED', 'ERROR'].includes(botState.status)) {
        botEngine.start();
      }
    }

    addSystemLog(
      'INFO',
      'AutoTrainer',
      `Auto-resumed ${row.duration_days}-day autonomous training after restart`,
      `Epochs completed so far: ${row.epochs_completed}; target end: ${row.target_end_at}`
    );

    if (Date.now() >= nextEpochMs) {
      void this.runEpoch(row.id);
    }
    this.emitUpdate();
  }

  public async runEpoch(explicitSessionId?: string) {
    if (this.isEpochRunning) return this.getStatus();

    const session = explicitSessionId
      ? (db.prepare(`SELECT * FROM training_sessions WHERE id = ?`).get(explicitSessionId) as any)
      : (db.prepare(`SELECT * FROM training_sessions ORDER BY started_at DESC LIMIT 1`).get() as any);

    if (!session) {
      throw new Error('No training session found. Start a 7-day training session first.');
    }

    if (session.status === 'RUNNING' && !this.checkDeadlineAndSafety(session.id)) {
      return this.getStatus();
    }

    const ctrl = getSystemControlState();
    if (ctrl.responseLevel === 'HARD_STOP') {
      return this.getStatus();
    }

    this.isEpochRunning = true;
    this.emitUpdate();

    try {
      const strategies = db
        .prepare(`SELECT * FROM strategies ORDER BY revalidation_required DESC, id ASC`)
        .all() as any[];
      if (strategies.length === 0) return this.getStatus();

      const idx = Number(session.current_strategy_index || 0) % strategies.length;
      const strat = strategies[idx];
      const nextEpochNum = Number(session.epochs_completed || 0) + 1;
      const valSymbols = ['SPY', 'NVDA', 'AAPL'];
      const externalBars = marketData.isLiveEnabled() ? await marketData.fetchBatchBars(valSymbols, 280) : undefined;
      const stratParams = JSON.parse(strat.parameters_json || '{}');

      // Ask Gemini AI Brain to propose an intelligent candidate variant (clamped & causally validated by Python!)
      const recentStratIters = db
        .prepare(
          `SELECT epoch_num as epochNum, regime_context as regimeContext, incumbent_score as incumbentScore, candidate_score as candidateScore, verdict, promoted FROM training_iterations WHERE strategy_id = ? ORDER BY created_at DESC LIMIT 5`
        )
        .all(strat.id) as any[];
      const latestRegRow = db
        .prepare(`SELECT regime FROM market_regimes WHERE symbol = 'SPY' ORDER BY computed_at DESC LIMIT 1`)
        .get() as { regime?: string } | undefined;

      const aiProposal = await aiBrain.proposeTrainingCandidate({
        epochNum: nextEpochNum,
        strategyId: strat.id,
        strategyKey: strat.key,
        strategyName: strat.name,
        currentParameters: stratParams,
        recentIterations: recentStratIters.map((r) => ({ ...r, promoted: Boolean(r.promoted) })),
        latestRegime: latestRegRow?.regime,
      });

      const result = await pythonEngine.call<{
        epochNum: number;
        strategyId: string;
        strategyName: string;
        strategyKey: string;
        regimeContext: string;
        incumbentScore: number;
        candidateScore: number;
        incumbentOosSharpe: number;
        candidateOosSharpe: number;
        candidateOosReturnPct: number;
        candidateOosDrawdownPct: number;
        verdict: string;
        shouldPromote: boolean;
        candidateLabel: string;
        candidateParameters: Record<string, any>;
        incumbentParameters: Record<string, any>;
        notes: string;
      }>(
        'train_epoch',
        {
          epochNum: nextEpochNum,
          strategy: {
            id: strat.id,
            key: strat.key,
            name: strat.name,
            version: strat.version,
            timeframe: strat.timeframe,
            parameters: stratParams,
            revalidationRequired: Boolean(strat.revalidation_required),
          },
          symbols: valSymbols,
          periodDays: 200,
          externalBars,
          aiCandidate: aiProposal ? { label: aiProposal.label, params: aiProposal.params } : undefined,
        },
        45000
      );

      const now = new Date().toISOString();
      const willPromote = Boolean(result.shouldPromote && session.auto_promote);
      let newVersion: number | null = null;

      db.transaction(() => {
        if (willPromote) {
          newVersion = Number(strat.version || 1) + 1;
          db.prepare(`
            UPDATE strategies
            SET parameters_json = ?,
                version = ?,
                drift_state = 'HEALTHY',
                revalidation_required = 0,
                last_validated_at = ?,
                updated_at = ?
            WHERE id = ?
          `).run(JSON.stringify(result.candidateParameters), newVersion, now, now, strat.id);

          db.prepare(`
            INSERT INTO strategy_versions (id, strategy_id, version, parameters_json, risk_rules_json, change_note, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(
            randomUUID(),
            strat.id,
            newVersion,
            JSON.stringify(result.candidateParameters),
            strat.risk_rules_json || '{}',
            `[Auto-Train Epoch #${nextEpochNum}] ${result.candidateLabel}: score ${result.incumbentScore} -> ${result.candidateScore} (OOS Sharpe ${result.candidateOosSharpe})`,
            now
          );

          db.prepare(`UPDATE strategy_drift_events SET resolved = 1 WHERE strategy_id = ? AND resolved = 0`).run(strat.id);
        }

        db.prepare(`
          INSERT INTO training_iterations (
            id, session_id, epoch_num, strategy_id, strategy_name, strategy_key,
            previous_version, new_version, regime_context, incumbent_score, candidate_score,
            incumbent_oos_sharpe, candidate_oos_sharpe, candidate_oos_return_pct,
            candidate_oos_drawdown_pct, verdict, promoted, candidate_params_json,
            incumbent_params_json, notes, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          randomUUID(),
          session.id,
          nextEpochNum,
          strat.id,
          strat.name,
          strat.key,
          strat.version,
          newVersion,
          result.regimeContext,
          result.incumbentScore,
          result.candidateScore,
          result.incumbentOosSharpe,
          result.candidateOosSharpe,
          result.candidateOosReturnPct,
          result.candidateOosDrawdownPct,
          result.verdict,
          willPromote ? 1 : 0,
          JSON.stringify(result.candidateParameters || {}),
          JSON.stringify(result.incumbentParameters || {}),
          result.notes,
          now
        );

        const nextIso =
          session.status === 'RUNNING'
            ? new Date(Date.now() + Math.round(Number(session.interval_minutes || 5) * 60_000)).toISOString()
            : null;

        db.prepare(`
          UPDATE training_sessions
          SET epochs_completed = ?,
              promotions_count = promotions_count + ?,
              current_strategy_index = ?,
              last_epoch_at = ?,
              next_epoch_at = ?,
              summary = ?,
              updated_at = ?
          WHERE id = ?
        `).run(
          nextEpochNum,
          willPromote ? 1 : 0,
          (idx + 1) % strategies.length,
          now,
          nextIso,
          `Epoch #${nextEpochNum}: evaluated ${strat.name} (${result.regimeContext}) — ${willPromote ? `promoted v${newVersion}` : 'kept incumbent'}.`,
          now,
          session.id
        );
      })();

      if (willPromote && newVersion !== null) {
        addAuditLog(
          'system',
          'AUTO_TRAIN_PROMOTE',
          strat.id,
          `Epoch #${nextEpochNum}: ${strat.name} v${strat.version} -> v${newVersion} (fitness ${result.incumbentScore} -> ${result.candidateScore})`
        );
        addSystemLog(
          'INFO',
          'AutoTrainer',
          `Promoted ${strat.name} to v${newVersion}`,
          result.notes
        );
        await dispatchNotification({
          severity: 'success',
          title: `Strategy Auto-Upgraded: ${strat.name} v${newVersion}`,
          message: `Epoch #${nextEpochNum} improved fitness ${result.incumbentScore} -> ${result.candidateScore} (OOS Sharpe ${result.candidateOosSharpe}).`,
        });
      } else {
        addSystemLog('INFO', 'AutoTrainer', `Epoch #${nextEpochNum} (${strat.name}) complete`, result.notes);
      }

      // Trigger a paper bot cycle alongside training if paper bot is enabled & running cleanly
      if (session.run_paper_bot && session.status === 'RUNNING') {
        const bState = botEngine.getState();
        if (!bState.killSwitchActive && !['STOPPED', 'PAUSED', 'OFFLINE'].includes(bState.status)) {
          void botEngine.runCycle();
        }
      }
    } catch (err: any) {
      addSystemLog('ERROR', 'AutoTrainer', 'Training epoch encountered error', err.message || 'Unknown error');
    } finally {
      this.isEpochRunning = false;
      this.emitUpdate();
    }

    return this.getStatus();
  }
}

export const trainingEngine = new AutonomousTrainingEngine();
