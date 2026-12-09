import { randomUUID } from 'crypto';
import { addAuditLog, addSystemLog, db } from './db';
import { pythonEngine } from './pythonBridge';
import { recordRiskEventV2 } from './recovery';

export interface ChallengerRecord {
  id: string;
  strategyId: string;
  strategyName: string;
  incumbentVersion: number;
  candidateVersion: number;
  candidateLabel: string;
  candidateParams: Record<string, any>;
  incumbentParams: Record<string, any>;
  holdoutWindowKey: string | null;
  validationSummary: Record<string, any>;
  status: 'CHALLENGER' | 'ADOPTED' | 'ROLLED_BACK' | 'SUPERSEDED';
  sizeMultiplier: number;
  minLiveTrades: number;
  tradesCompleted: number;
  winsCount: number;
  challengerPnl: number;
  incumbentExpectancy: number;
  startedAt: string;
  completedAt: string | null;
  rollbackReason: string | null;
}

function mapRow(r: any): ChallengerRecord {
  return {
    id: r.id,
    strategyId: r.strategy_id,
    strategyName: r.strategy_name,
    incumbentVersion: Number(r.incumbent_version || 1),
    candidateVersion: Number(r.candidate_version || 2),
    candidateLabel: r.candidate_label || '',
    candidateParams: JSON.parse(r.candidate_params_json || '{}'),
    incumbentParams: JSON.parse(r.incumbent_params_json || '{}'),
    holdoutWindowKey: r.holdout_window_key || null,
    validationSummary: JSON.parse(r.validation_summary_json || '{}'),
    status: r.status,
    sizeMultiplier: Number(r.size_multiplier ?? 0.5),
    minLiveTrades: Number(r.min_live_trades ?? 20),
    tradesCompleted: Number(r.trades_completed ?? 0),
    winsCount: Number(r.wins_count ?? 0),
    challengerPnl: Number(r.challenger_pnl ?? 0),
    incumbentExpectancy: Number(r.incumbent_expectancy ?? 0),
    startedAt: r.started_at,
    completedAt: r.completed_at || null,
    rollbackReason: r.rollback_reason || null,
  };
}

export function registerChallenger(params: {
  strategyId: string;
  strategyName: string;
  incumbentVersion: number;
  candidateLabel: string;
  candidateParams: Record<string, any>;
  incumbentParams: Record<string, any>;
  holdoutWindowKey?: string;
  validationSummary?: Record<string, any>;
  sizeMultiplier?: number;
  minLiveTrades?: number;
}): ChallengerRecord {
  const now = new Date().toISOString();

  // Supersede any existing open challenger for the same strategy
  db.prepare(`
    UPDATE strategy_challengers
    SET status = 'SUPERSEDED', completed_at = ?
    WHERE strategy_id = ? AND status = 'CHALLENGER'
  `).run(now, params.strategyId);

  // Compute incumbent realized expectancy from live-data paper trades if >= 5 exist
  const incStats = db
    .prepare(`
      SELECT COUNT(*) as cnt, AVG(pnl) as avg_pnl
      FROM trades
      WHERE account_id = 'paper_primary'
        AND strategy_id = ?
        AND (challenger_id IS NULL OR challenger_id = '')
        AND data_source = 'live_api'
    `)
    .get(params.strategyId) as { cnt: number; avg_pnl: number | null };

  const incumbentExpectancy =
    incStats && incStats.cnt >= 5 && incStats.avg_pnl !== null
      ? Number(incStats.avg_pnl.toFixed(2))
      : 0;

  const id = randomUUID();
  const candidateVersion = Number(params.incumbentVersion || 1) + 1;
  const sizeMultiplier = Math.min(0.75, Math.max(0.25, Number(params.sizeMultiplier ?? 0.5)));
  const minLiveTrades = Math.max(5, Math.round(Number(params.minLiveTrades ?? 20)));

  db.prepare(`
    INSERT INTO strategy_challengers (
      id, strategy_id, strategy_name, incumbent_version, candidate_version,
      candidate_label, candidate_params_json, incumbent_params_json, holdout_window_key,
      validation_summary_json, status, size_multiplier, min_live_trades,
      trades_completed, wins_count, challenger_pnl, incumbent_expectancy, started_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CHALLENGER', ?, ?, 0, 0, 0, ?, ?)
  `).run(
    id,
    params.strategyId,
    params.strategyName,
    params.incumbentVersion,
    candidateVersion,
    params.candidateLabel,
    JSON.stringify(params.candidateParams || {}),
    JSON.stringify(params.incumbentParams || {}),
    params.holdoutWindowKey || null,
    JSON.stringify(params.validationSummary || {}),
    sizeMultiplier,
    minLiveTrades,
    incumbentExpectancy,
    now
  );

  addSystemLog(
    'INFO',
    'Challenger',
    `Registered Challenger v${candidateVersion} for ${params.strategyName}`,
    `${params.candidateLabel} running at ${sizeMultiplier}x size pending ${minLiveTrades} live-paper trades (incumbent untouched).`
  );
  addAuditLog('auto_trainer', 'CHALLENGER_REGISTERED', params.strategyId, `Challenger ${id} v${candidateVersion}`);

  const row = db.prepare(`SELECT * FROM strategy_challengers WHERE id = ?`).get(id);
  return mapRow(row);
}

export function getActiveChallenger(strategyId: string): ChallengerRecord | null {
  if (!strategyId) return null;
  const row = db
    .prepare(`SELECT * FROM strategy_challengers WHERE strategy_id = ? AND status = 'CHALLENGER' ORDER BY started_at DESC LIMIT 1`)
    .get(strategyId);
  return row ? mapRow(row) : null;
}

export function getChallengerHistory(limit = 30): ChallengerRecord[] {
  const rows = db
    .prepare(`SELECT * FROM strategy_challengers ORDER BY started_at DESC LIMIT ?`)
    .all(limit) as any[];
  return rows.map(mapRow);
}

export async function recordChallengerTradeAndEvaluate(params: {
  tradeId: string;
  challengerId: string;
  strategyId: string;
  realizedPnl: number;
}): Promise<{ status: 'CHALLENGER' | 'ADOPTED' | 'ROLLED_BACK' | 'NOT_FOUND'; reason?: string; challenger?: ChallengerRecord }> {
  const row = db
    .prepare(`SELECT * FROM strategy_challengers WHERE id = ? AND status = 'CHALLENGER'`)
    .get(params.challengerId) as any;
  if (!row) {
    return { status: 'NOT_FOUND' };
  }

  const ch = mapRow(row);
  const newTrades = ch.tradesCompleted + 1;
  const newWins = ch.winsCount + (params.realizedPnl > 0 ? 1 : 0);
  const newPnl = Number((ch.challengerPnl + params.realizedPnl).toFixed(2));
  const now = new Date().toISOString();

  db.prepare(`
    UPDATE strategy_challengers
    SET trades_completed = ?, wins_count = ?, challenger_pnl = ?
    WHERE id = ?
  `).run(newTrades, newWins, newPnl, ch.id);

  const chTrades = db
    .prepare(`
      SELECT pnl, pnl_pct as pnlPct, exit_date as exitDate
      FROM trades
      WHERE account_id = 'paper_primary' AND challenger_id = ?
      ORDER BY exit_date ASC
    `)
    .all(ch.id) as any[];

  const acct = db.prepare(`SELECT starting_balance, cash_balance FROM trading_accounts WHERE id = 'paper_primary'`).get() as any;
  const equity = Number(acct?.starting_balance || acct?.cash_balance || 100000);
  const oosBaseline = ch.validationSummary?.outOfSample || undefined;

  let driftRes: any = null;
  try {
    driftRes = await pythonEngine.call('evaluate_strategy_drift', {
      strategy: { id: ch.strategyId, name: `${ch.strategyName} (Challenger v${ch.candidateVersion})` },
      trades: chTrades,
      validationBaseline: oosBaseline,
      accountEquity: equity,
    });
  } catch {
    driftRes = null;
  }

  const challengerExpectancy = newPnl / Math.max(1, newTrades);

  // Automatic rollback on drift degradation (reusing quant_engine/drift.py)
  const driftFailed = driftRes && (driftRes.healthState === 'DEGRADED' || driftRes.healthState === 'SUSPENDED');
  if (driftFailed) {
    const reason = `Auto-rolled back via drift.py (${driftRes.healthState}): ${(driftRes.reasons || []).join('; ')}`;
    db.prepare(`
      UPDATE strategy_challengers
      SET status = 'ROLLED_BACK', completed_at = ?, rollback_reason = ?
      WHERE id = ?
    `).run(now, reason, ch.id);

    db.prepare(`
      INSERT INTO strategy_drift_events (id, strategy_id, strategy_name, previous_state, new_state, severity, details, requires_revalidation, resolved, created_at)
      VALUES (?, ?, ?, 'CHALLENGER', 'ROLLED_BACK', 'CRITICAL', ?, 1, 1, ?)
    `).run(randomUUID(), ch.strategyId, ch.strategyName, reason, now);

    recordRiskEventV2({
      category: 'STRATEGY_DEGRADATION',
      severity: 'CRITICAL',
      ruleName: 'CHALLENGER_AUTO_ROLLBACK',
      affectedEntity: `${ch.strategyName} v${ch.candidateVersion}`,
      actionTaken: 'REVERTED_TO_INCUMBENT',
      details: reason,
      responseLevel: 'CAUTION',
    });
    addSystemLog('WARN', 'Challenger', `Rolled back ${ch.strategyName} Challenger v${ch.candidateVersion}`, reason);
    const updated = mapRow(db.prepare(`SELECT * FROM strategy_challengers WHERE id = ?`).get(ch.id));
    return { status: 'ROLLED_BACK', reason, challenger: updated };
  }

  // Confirmation milestone check (>= 20 live paper trades)
  if (newTrades >= ch.minLiveTrades) {
    const beatsIncumbent = challengerExpectancy >= ch.incumbentExpectancy && challengerExpectancy >= 0;
    if (beatsIncumbent) {
      db.prepare(`
        UPDATE strategy_challengers
        SET status = 'ADOPTED', completed_at = ?
        WHERE id = ?
      `).run(now, ch.id);

      db.prepare(`
        UPDATE strategies
        SET parameters_json = ?, version = ?, revalidation_required = 0, updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(ch.candidateParams), ch.candidateVersion, now, ch.strategyId);

      const stratRow = db.prepare(`SELECT risk_rules_json FROM strategies WHERE id = ?`).get(ch.strategyId) as any;
      db.prepare(`
        INSERT INTO strategy_versions (id, strategy_id, version, parameters_json, risk_rules_json, change_note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        ch.strategyId,
        ch.candidateVersion,
        JSON.stringify(ch.candidateParams),
        stratRow?.risk_rules_json || '{}',
        `Adopted Challenger '${ch.candidateLabel}' after ${newTrades} live-paper trades ($${challengerExpectancy.toFixed(2)}/trade vs incumbent $${ch.incumbentExpectancy.toFixed(2)}/trade).`,
        now
      );

      addSystemLog(
        'INFO',
        'Challenger',
        `Adopted ${ch.strategyName} v${ch.candidateVersion}`,
        `${newTrades} live-paper trades · Avg P&L $${challengerExpectancy.toFixed(2)}/trade vs incumbent $${ch.incumbentExpectancy.toFixed(2)}/trade`
      );
      addAuditLog('challenger_manager', 'ADOPT_CHALLENGER', ch.strategyId, `Promoted Challenger ${ch.id} to v${ch.candidateVersion}`);
      const updated = mapRow(db.prepare(`SELECT * FROM strategy_challengers WHERE id = ?`).get(ch.id));
      return { status: 'ADOPTED', challenger: updated };
    }

    const failReason = `Challenger underperformed incumbent after ${newTrades} live-paper trades ($${challengerExpectancy.toFixed(2)} vs $${ch.incumbentExpectancy.toFixed(2)}/trade).`;
    db.prepare(`
      UPDATE strategy_challengers
      SET status = 'ROLLED_BACK', completed_at = ?, rollback_reason = ?
      WHERE id = ?
    `).run(now, failReason, ch.id);
    addSystemLog('WARN', 'Challenger', `Rolled back ${ch.strategyName} Challenger v${ch.candidateVersion}`, failReason);
    const updated = mapRow(db.prepare(`SELECT * FROM strategy_challengers WHERE id = ?`).get(ch.id));
    return { status: 'ROLLED_BACK', reason: failReason, challenger: updated };
  }

  const updated = mapRow(db.prepare(`SELECT * FROM strategy_challengers WHERE id = ?`).get(ch.id));
  return { status: 'CHALLENGER', challenger: updated };
}
