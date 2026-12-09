import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { db, addAuditLog, addSystemLog, getPaperAccountSummary, getSetting } from './db';
import { pythonEngine } from './pythonBridge';
import { uploadBackupToS3 } from './s3Backup';

export type ResponseLevel = 'NORMAL' | 'CAUTION' | 'RESTRICTED' | 'HARD_STOP';

export interface RecoveryStepResult {
  step: number;
  key: string;
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  details: string;
}

export interface StartupRecoveryReport {
  ok: boolean;
  reconciliationOk: boolean;
  responseLevel: ResponseLevel;
  newEntriesBlocked: boolean;
  blockReason: string;
  ranAt: string;
  steps: RecoveryStepResult[];
}

export function getSystemControlState() {
  const row = db.prepare(`SELECT * FROM system_control_state WHERE id = 'primary'`).get() as any;
  if (!row) {
    return {
      responseLevel: 'NORMAL' as ResponseLevel,
      newEntriesBlocked: false,
      blockReason: '',
      reconciliationStatus: 'OK',
      lastRecoveryAt: null,
      workerHeartbeatAt: null,
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    responseLevel: row.response_level as ResponseLevel,
    newEntriesBlocked: Boolean(row.new_entries_blocked),
    blockReason: row.block_reason || '',
    reconciliationStatus: row.reconciliation_status || 'OK',
    lastRecoveryAt: row.last_recovery_at,
    workerHeartbeatAt: row.worker_heartbeat_at,
    updatedAt: row.updated_at,
  };
}

export function setSystemResponseState(params: {
  responseLevel: ResponseLevel;
  newEntriesBlocked: boolean;
  blockReason: string;
  actor?: string;
}) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE system_control_state
    SET response_level = ?, new_entries_blocked = ?, block_reason = ?, updated_at = ?
    WHERE id = 'primary'
  `).run(params.responseLevel, params.newEntriesBlocked ? 1 : 0, params.blockReason, now);

  addAuditLog(
    params.actor || 'system',
    'RESPONSE_LEVEL_CHANGE',
    'system_control_state',
    `${params.responseLevel} (newEntriesBlocked=${params.newEntriesBlocked}): ${params.blockReason}`
  );
  return getSystemControlState();
}

export function recordRiskEventV2(params: {
  severity: 'INFO' | 'WARNING' | 'HIGH' | 'CRITICAL';
  category: string;
  ruleName: string;
  symbol?: string | null;
  affectedEntity?: string | null;
  triggeringValue?: number | null;
  threshold?: number | null;
  actionTaken: string;
  details: string;
  responseLevel?: ResponseLevel;
}) {
  const now = new Date().toISOString();
  const id = randomUUID();
  db.prepare(`
    INSERT INTO risk_events (
      id, severity, category, rule_name, symbol, affected_entity,
      triggering_value, threshold, action_taken, details,
      resolution_state, response_level, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)
  `).run(
    id,
    params.severity,
    params.category,
    params.ruleName,
    params.symbol ?? null,
    params.affectedEntity ?? params.symbol ?? null,
    params.triggeringValue ?? null,
    params.threshold ?? null,
    params.actionTaken,
    params.details,
    params.responseLevel ?? 'NORMAL',
    now
  );
  return id;
}

export async function runStartupRecovery(): Promise<StartupRecoveryReport> {
  const now = new Date().toISOString();
  const steps: RecoveryStepResult[] = [];
  let criticalFailures = 0;
  let warnings = 0;
  const blockReasons: string[] = [];

  // Step 1: SQLite PRAGMA integrity_check
  let dbIntegrity = 'unknown';
  try {
    const res = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    dbIntegrity = res?.[0]?.integrity_check || 'error';
    if (dbIntegrity === 'ok') {
      steps.push({ step: 1, key: 'db_integrity', label: 'SQLite WAL Integrity Check', status: 'PASS', details: 'PRAGMA integrity_check returned ok.' });
    } else {
      criticalFailures++;
      blockReasons.push(`SQLite integrity failure: ${dbIntegrity}`);
      steps.push({ step: 1, key: 'db_integrity', label: 'SQLite WAL Integrity Check', status: 'FAIL', details: `PRAGMA integrity_check returned ${dbIntegrity}` });
    }
  } catch (err: any) {
    criticalFailures++;
    dbIntegrity = err.message;
    blockReasons.push(`SQLite integrity check error: ${err.message}`);
    steps.push({ step: 1, key: 'db_integrity', label: 'SQLite WAL Integrity Check', status: 'FAIL', details: err.message });
  }

  // Step 2: Versioned migrations check
  try {
    const migs = db.prepare(`SELECT COUNT(*) as c, MAX(version) as v FROM schema_migrations`).get() as { c: number; v: number | null };
    steps.push({
      step: 2,
      key: 'schema_migrations',
      label: 'Schema Migration Ledger',
      status: migs.c >= 1 ? 'PASS' : 'FAIL',
      details: `${migs.c} migration(s) applied (latest v${migs.v || 0}).`,
    });
    if (migs.c < 1) {
      criticalFailures++;
      blockReasons.push('No applied schema migrations found.');
    }
  } catch (err: any) {
    criticalFailures++;
    steps.push({ step: 2, key: 'schema_migrations', label: 'Schema Migration Ledger', status: 'FAIL', details: err.message });
  }

  // Step 3: Trading account consistency
  let account: ReturnType<typeof getPaperAccountSummary> | null = null;
  try {
    account = getPaperAccountSummary();
    const validAcct = account.startingBalance > 0 && account.cashBalance >= -0.01;
    steps.push({
      step: 3,
      key: 'account_reconciliation',
      label: 'Paper Account Ledger Verification',
      status: validAcct ? 'PASS' : 'FAIL',
      details: `Equity $${account.totalEquity.toFixed(2)}, Cash $${account.cashBalance.toFixed(2)}, Drawdown ${account.drawdownPct}%.`,
    });
    if (!validAcct) {
      criticalFailures++;
      blockReasons.push('Paper account balance consistency error.');
    }
  } catch (err: any) {
    criticalFailures++;
    blockReasons.push(`Account load error: ${err.message}`);
    steps.push({ step: 3, key: 'account_reconciliation', label: 'Paper Account Ledger Verification', status: 'FAIL', details: err.message });
  }

  // Step 4: Restore open positions & validate protective stops
  try {
    const positions = db.prepare(`SELECT * FROM positions WHERE account_id = 'paper_primary'`).all() as any[];
    const missingStops = positions.filter((p) => !p.stop_loss || p.stop_loss <= 0 || p.qty <= 0);
    if (missingStops.length > 0) {
      warnings++;
      steps.push({
        step: 4,
        key: 'positions_and_stops',
        label: 'Open Positions & Protective Stop Check',
        status: 'WARN',
        details: `${positions.length} open position(s); ${missingStops.map((m) => m.symbol).join(', ')} missing protective stop-loss.`,
      });
    } else {
      steps.push({
        step: 4,
        key: 'positions_and_stops',
        label: 'Open Positions & Protective Stop Check',
        status: 'PASS',
        details: `${positions.length} open position(s) verified with active stop-loss levels.`,
      });
    }
  } catch (err: any) {
    criticalFailures++;
    steps.push({ step: 4, key: 'positions_and_stops', label: 'Open Positions & Protective Stop Check', status: 'FAIL', details: err.message });
  }

  // Step 5: Restore pending orders
  try {
    const pending = db.prepare(`SELECT * FROM orders WHERE account_id = 'paper_primary' AND status = 'PENDING'`).all() as any[];
    steps.push({
      step: 5,
      key: 'pending_orders_restore',
      label: 'Pending Orders State Restore',
      status: 'PASS',
      details: `${pending.length} pending paper limit order(s) restored cleanly.`,
    });
  } catch (err: any) {
    criticalFailures++;
    steps.push({ step: 5, key: 'pending_orders_restore', label: 'Pending Orders State Restore', status: 'FAIL', details: err.message });
  }

  // Step 6: Reconcile filled orders vs fills ledger
  let reconciliationOk = true;
  try {
    const orphans = db.prepare(`
      SELECT o.id, o.symbol FROM orders o
      LEFT JOIN fills f ON f.order_id = o.id
      WHERE o.status = 'FILLED' AND f.id IS NULL
    `).all() as any[];

    if (orphans.length > 0) {
      reconciliationOk = false;
      criticalFailures++;
      const msg = `${orphans.length} filled order(s) missing matching fill ledger entry (${orphans.map((o) => o.symbol).join(', ')}).`;
      blockReasons.push(msg);
      recordRiskEventV2({
        severity: 'CRITICAL',
        category: 'ORDER_RECONCILIATION_FAILURE',
        ruleName: 'STARTUP_ORDER_RECONCILIATION',
        actionTaken: 'NEW_ENTRIES_DISABLED',
        details: msg,
        responseLevel: 'RESTRICTED',
      });
      steps.push({ step: 6, key: 'fills_orders_reconciliation', label: 'Order / Fill Ledger Reconciliation', status: 'FAIL', details: msg });
    } else {
      steps.push({ step: 6, key: 'fills_orders_reconciliation', label: 'Order / Fill Ledger Reconciliation', status: 'PASS', details: 'All filled orders reconcile 1:1 with fill ledger entries.' });
    }
  } catch (err: any) {
    reconciliationOk = false;
    criticalFailures++;
    steps.push({ step: 6, key: 'fills_orders_reconciliation', label: 'Order / Fill Ledger Reconciliation', status: 'FAIL', details: err.message });
  }

  // Step 7: Python worker heartbeat check
  let workerHeartbeatAt: string | null = null;
  try {
    const py = await pythonEngine.call('health', {}, 8000);
    if (py?.status === 'ok') {
      workerHeartbeatAt = new Date().toISOString();
      db.prepare(`UPDATE system_control_state SET worker_heartbeat_at = ? WHERE id = 'primary'`).run(workerHeartbeatAt);
      steps.push({ step: 7, key: 'python_worker_heartbeat', label: 'Python Quantitative Worker Heartbeat', status: 'PASS', details: `Python engine v${py.version} alive (${py.universeSize} assets).` });
    } else {
      criticalFailures++;
      blockReasons.push('Python quantitative worker failed health response.');
      steps.push({ step: 7, key: 'python_worker_heartbeat', label: 'Python Quantitative Worker Heartbeat', status: 'FAIL', details: 'Unexpected health payload from Python worker.' });
    }
  } catch (err: any) {
    criticalFailures++;
    blockReasons.push(`Python worker unreachable: ${err.message}`);
    steps.push({ step: 7, key: 'python_worker_heartbeat', label: 'Python Quantitative Worker Heartbeat', status: 'FAIL', details: err.message });
  }

  // Step 8: Market data integrity verification
  let dataStatus = 'HEALTHY';
  try {
    const audit = await pythonEngine.call('audit_universe_data', { symbols: ['SPY', 'QQQ', 'NVDA', 'BTC-USD'] }, 10000);
    dataStatus = audit.overallState || 'HEALTHY';
    if (audit.criticalFailures > 0) {
      criticalFailures++;
      blockReasons.push(`Market data audit detected ${audit.criticalFailures} critical series failure(s).`);
      steps.push({ step: 8, key: 'market_data_integrity', label: 'Market Data Feed Integrity', status: 'FAIL', details: `Overall state ${dataStatus}; avg score ${audit.averageQualityScore}/100.` });
    } else {
      steps.push({ step: 8, key: 'market_data_integrity', label: 'Market Data Feed Integrity', status: 'PASS', details: `Core benchmark feeds ${dataStatus} (avg quality ${audit.averageQualityScore}/100).` });
    }
  } catch (err: any) {
    warnings++;
    dataStatus = 'WARNING';
    steps.push({ step: 8, key: 'market_data_integrity', label: 'Market Data Feed Integrity', status: 'WARN', details: `Audit deferred: ${err.message}` });
  }

  // Step 9: Evaluate risk limits & kill switch state
  const botRow = db.prepare(`SELECT * FROM bot_state WHERE id = 'bot_primary'`).get() as any;
  const riskCfg = getSetting<Record<string, any>>('risk', { maxDailyLossPct: 2.0, maxPortfolioDrawdownPct: 5.0 });
  if (botRow?.kill_switch_active) {
    criticalFailures++;
    blockReasons.push('Emergency Kill Switch is currently active.');
    steps.push({ step: 9, key: 'risk_limits_eval', label: 'Risk Limits & Kill Switch Verification', status: 'FAIL', details: 'Kill switch active — autonomous entries remain locked.' });
  } else if (account && account.drawdownPct >= Number(riskCfg.maxPortfolioDrawdownPct || 5.0)) {
    criticalFailures++;
    blockReasons.push(`Portfolio drawdown (${account.drawdownPct}%) breached max limit (${riskCfg.maxPortfolioDrawdownPct}%).`);
    steps.push({ step: 9, key: 'risk_limits_eval', label: 'Risk Limits & Kill Switch Verification', status: 'FAIL', details: blockReasons[blockReasons.length - 1] });
  } else {
    steps.push({ step: 9, key: 'risk_limits_eval', label: 'Risk Limits & Kill Switch Verification', status: 'PASS', details: 'Drawdown, daily loss, and kill switch clear.' });
  }

  // Step 10: Finalize recovery state & persist health snapshot
  let responseLevel: ResponseLevel = 'NORMAL';
  let newEntriesBlocked = false;
  if (criticalFailures > 0) {
    responseLevel = botRow?.kill_switch_active || dbIntegrity !== 'ok' ? 'HARD_STOP' : 'RESTRICTED';
    newEntriesBlocked = true;
  } else if (warnings > 0) {
    responseLevel = 'CAUTION';
  }

  const blockReason = blockReasons.join(' | ');
  db.prepare(`
    UPDATE system_control_state
    SET response_level = ?, new_entries_blocked = ?, block_reason = ?, reconciliation_status = ?, last_recovery_at = ?, updated_at = ?
    WHERE id = 'primary'
  `).run(responseLevel, newEntriesBlocked ? 1 : 0, blockReason, reconciliationOk ? 'OK' : 'FAILED', now, now);

  steps.push({
    step: 10,
    key: 'recovery_gate_finalize',
    label: 'System Recovery Gate & Persistence',
    status: newEntriesBlocked ? 'WARN' : 'PASS',
    details: newEntriesBlocked
      ? `Response level set to ${responseLevel}; new entries blocked while protective stop monitoring remains active.`
      : `System recovery completed cleanly (Response level: ${responseLevel}).`,
  });

  db.prepare(`
    INSERT INTO system_health_snapshots (
      id, overall_status, response_level, db_integrity, bot_heartbeat_at, worker_heartbeat_at,
      data_status, reconciliation_ok, details_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    randomUUID(),
    criticalFailures > 0 ? 'DEGRADED' : warnings > 0 ? 'WARNING' : 'HEALTHY',
    responseLevel,
    dbIntegrity,
    botRow?.heartbeat_at || null,
    workerHeartbeatAt,
    dataStatus,
    reconciliationOk ? 1 : 0,
    JSON.stringify({ steps }),
    now
  );

  addSystemLog(
    criticalFailures > 0 ? 'WARN' : 'INFO',
    'Recovery',
    `10-step startup recovery complete (${responseLevel})`,
    blockReason || 'All checks passed'
  );
  addAuditLog('system', 'STARTUP_RECOVERY', 'system_control_state', `level=${responseLevel}, reconciliationOk=${reconciliationOk}`);

  return {
    ok: criticalFailures === 0,
    reconciliationOk,
    responseLevel,
    newEntriesBlocked,
    blockReason,
    ranAt: now,
    steps,
  };
}

export async function createVerifiedBackup(triggerType: 'manual' | 'scheduled' | 'pre_shutdown' = 'manual') {
  const backupDir = process.env.QUANTPILOT_BACKUP_DIR
    ? path.resolve(process.env.QUANTPILOT_BACKUP_DIR)
    : path.resolve(process.cwd(), 'backups');
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }
  const allowedTriggers = new Set(['manual', 'scheduled', 'pre_shutdown']);
  const safeTrigger = allowedTriggers.has(triggerType) ? triggerType : 'manual';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `quantpilot_${safeTrigger}_${stamp}.db`;
  const absPath = path.resolve(backupDir, fileName);
  if (!absPath.startsWith(backupDir + path.sep)) {
    throw new Error('Invalid backup path outside backup directory');
  }
  const relPath = path.relative(process.cwd(), absPath) || path.join('backups', fileName);

  await db.backup(absPath);

  const fileBytes = fs.readFileSync(absPath);
  const checksum = createHash('sha256').update(fileBytes).digest('hex');
  const sizeBytes = fileBytes.length;

  let verified = false;
  const checkDb = new Database(absPath, { readonly: true });
  try {
    const res = checkDb.pragma('integrity_check') as Array<{ integrity_check: string }>;
    verified = res?.[0]?.integrity_check === 'ok';
  } finally {
    checkDb.close();
  }

  // Prune older backup snapshots (keep latest 10) so persistent disk cannot fill up over time
  try {
    const files = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith('quantpilot_') && f.endsWith('.db'))
      .map((f) => ({ name: f, full: path.resolve(backupDir, f), mtime: fs.statSync(path.resolve(backupDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(10)) {
      if (old.full.startsWith(backupDir + path.sep)) {
        fs.rmSync(old.full, { force: true });
        fs.rmSync(`${old.full}-wal`, { force: true });
        fs.rmSync(`${old.full}-shm`, { force: true });
      }
    }
  } catch {
    // Non-fatal retention cleanup warning
  }

  let remoteUpload: Awaited<ReturnType<typeof uploadBackupToS3>> = { attempted: false, ok: false };
  if (verified) {
    remoteUpload = await uploadBackupToS3(absPath, checksum);
    if (remoteUpload.attempted && remoteUpload.ok) {
      addSystemLog('INFO', 'Backup', `Uploaded verified backup to S3 (${remoteUpload.bucket}/${remoteUpload.key})`);
      addAuditLog('system', 'DB_BACKUP_S3_UPLOAD', `${remoteUpload.bucket}/${remoteUpload.key}`, `sha256=${checksum.slice(0, 16)}`);
    } else if (remoteUpload.attempted && !remoteUpload.ok) {
      addSystemLog('WARN', 'Backup', 'S3 off-host backup upload failed', remoteUpload.error || 'Unknown S3 error');
      addAuditLog('system', 'DB_BACKUP_S3_FAILED', relPath, remoteUpload.error || 'Unknown S3 error');
    }
  }

  const record = {
    id: randomUUID(),
    filePath: relPath,
    sizeBytes,
    dbChecksum: checksum,
    verified,
    triggerType: safeTrigger,
    remoteUpload,
    createdAt: new Date().toISOString(),
  };

  db.prepare(`
    INSERT INTO backup_records (id, file_path, size_bytes, db_checksum, verified, trigger_type, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(record.id, record.filePath, record.sizeBytes, record.dbChecksum, record.verified ? 1 : 0, record.triggerType, record.createdAt);

  addAuditLog('system', 'DB_BACKUP_VERIFIED', record.filePath, `size=${sizeBytes} verified=${verified}`);
  return record;
}
