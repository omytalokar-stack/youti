import cron from 'node-cron';
import AutomationScheduleState from '../models/AutomationScheduleState.js';
import YouTubeCredential from '../models/YouTubeCredential.js';
import BrainMemory from '../models/BrainMemory.js';
import PangeSystemState from '../models/PangeSystemState.js';
import { publishAutomatedShort, runIfRenderPipelineIdle } from './automationService.js';
import {
  getPangeScheduledHourFromState,
  getPangeScheduledHourIST,
  PANGE_SCAN_INTERVAL_MS,
  runPangeCheckpointScan,
} from './pangeSystemService.js';
import {
  getMissedRunReason,
  getScheduleCycleDate,
  getScheduleLocalDate,
  getTodayAutomationStatus,
  markScheduleCycleSuccessful,
  recordAutomationRun,
} from './automationScheduleStateService.js';
import { claimChannelLease, releaseChannelLease } from './automationLockService.js';

const DEFAULT_DAILY_SCHEDULE = '0 16 * * *';
const RETRY_SCHEDULE = '*/30 * * * *';
const DEFAULT_TIMEZONE = 'Asia/Kolkata';
const DEFAULT_START_HOUR = 16;
const CHANNEL_STAGGER_MS = 10 * 60 * 1000;
let scheduledTask = null;
let retryTask = null;
let startupCatchUpTimer = null;
let lastPangeScanStartedAt = 0;

export function createCycleGuard() {
  let inProgress = false;
  return {
    run(task) {
      if (inProgress) {
        return false;
      }
      inProgress = true;
      void Promise.resolve()
        .then(task)
        .catch((error) => {
          console.error('[automation] Cycle check failed unexpectedly:', error);
        })
        .finally(() => {
          inProgress = false;
        });
      return true;
    },
    isRunning() {
      return inProgress;
    },
  };
}

const cycleGuard = createCycleGuard();

function startPangeCheckpointScan() {
  const now = Date.now();
  if (now - lastPangeScanStartedAt < PANGE_SCAN_INTERVAL_MS) return false;
  const scan = runIfRenderPipelineIdle(runPangeCheckpointScan);
  if (!scan) {
    console.info('[pange] Checkpoint scan deferred because the render pipeline is busy.');
    return false;
  }
  lastPangeScanStartedAt = now;
  void scan.then((result) => {
    if (result?.reason === 'active-publish-lease') lastPangeScanStartedAt = 0;
  }).catch((error) => {
    console.error('[pange] Checkpoint scan failed unexpectedly:', error);
  });
  return true;
}

export function triggerPangeCheckpointScan() {
  if (cycleGuard.isRunning()) return false;
  return startPangeCheckpointScan();
}

export function getNextChannelStartAt(previousStartAt, now = Date.now()) {
  return previousStartAt === null
    ? now
    : Math.max(now, previousStartAt + CHANNEL_STAGGER_MS);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function getNextRetryAt(now = Date.now()) {
  const retryIntervalMs = 30 * 60 * 1000;
  return new Date(Math.ceil((now + 1) / retryIntervalMs) * retryIntervalMs);
}

async function runScheduledAutomation(timezone, startHour) {
  let previousChannelStartedAt = null;
  try {
    console.info('[automation] Cycle check: loading connected channels.');
    const channelIds = (await YouTubeCredential.distinct('channelId')).sort();
    for (const channelId of channelIds) {
      let leaseId;
      let cycleDate;
      let channelStartHour = startHour;
      let step = 'checking-schedule-state';
      try {
        let scheduleState = await AutomationScheduleState.findOne({ channelId });
        channelStartHour = await getPangeScheduledHourIST(channelId, startHour);
        cycleDate = getScheduleCycleDate(
          new Date(),
          timezone,
          channelStartHour,
          scheduleState?.activeCycleDate,
          scheduleState?.lastSuccessfulCycleDate,
        );
        if (!cycleDate) {
          console.info(`[automation] Skipping because the ${String(channelStartHour).padStart(2, '0')}:00 ${timezone} start time has not arrived for channel ${channelId}.`);
          continue;
        }
        if (scheduleState?.lastSuccessfulCycleDate === cycleDate) {
          console.info(`[automation] Skipping because channel ${channelId} already succeeded for ${cycleDate}.`);
          continue;
        }
        console.info(`[automation] Cycle check: channel ${channelId} has a pending cycle for ${cycleDate}.`);
        const missedReason = getMissedRunReason(scheduleState, cycleDate);
        await AutomationScheduleState.findOneAndUpdate(
          { channelId },
          { $set: { lastMissedReason: missedReason } },
          { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
        );
        console.warn(`[automation] Catch-up for channel ${channelId}: ${missedReason}`);

        const nextChannelStartAt = getNextChannelStartAt(previousChannelStartedAt);
        await delay(Math.max(0, nextChannelStartAt - Date.now()));
        previousChannelStartedAt = Date.now();

        step = 'claiming-publish-lease';
        leaseId = await claimChannelLease(channelId);
        if (!leaseId) {
          console.info(`[automation] Skipping because another worker holds the publishing lease for channel ${channelId}.`);
          continue;
        }

        scheduleState = await AutomationScheduleState.findOne({ channelId });
        cycleDate = getScheduleCycleDate(
          new Date(),
          timezone,
          channelStartHour,
          scheduleState?.activeCycleDate,
          scheduleState?.lastSuccessfulCycleDate,
        );
        if (!cycleDate || scheduleState?.lastSuccessfulCycleDate === cycleDate) {
          console.info(`[automation] Skipping because channel ${channelId} no longer has a pending cycle.`);
          continue;
        }

        step = 'recording-cycle-start';
        await recordAutomationRun(channelId, {
          status: 'running',
          step: 'publishing',
          cycleDate,
          nextRetryAt: null,
        });

        step = 'publishing';
        const result = await publishAutomatedShort(channelId);

        step = 'marking-cycle-success';
        await markScheduleCycleSuccessful(channelId, cycleDate);
        console.log(`[automation] Published ${result.url} (${result.privacyStatus}) for channel ${channelId}.`);
        try {
          await recordAutomationRun(channelId, {
            status: 'succeeded',
            step: 'completed',
            nextRetryAt: null,
          });
        } catch (error) {
          console.error(`[automation] Upload succeeded for channel ${channelId}, but run status could not be saved:`, error);
        }
      } catch (error) {
        const failureStep = error.publishStage || step;
        console.error(`[automation] Cycle failed at step ${failureStep} for channel ${channelId}: ${error.message}`);
        console.error(error);
        try {
          await recordAutomationRun(channelId, {
            status: 'failed',
            step: failureStep,
            error: error.message,
            cycleDate,
            nextRetryAt: getNextRetryAt(),
          });
        } catch (statusError) {
          console.error(`[automation] Could not persist the failed cycle status for channel ${channelId}:`, statusError);
        }
      } finally {
        if (leaseId) {
          await releaseChannelLease(channelId, leaseId).catch((error) => {
            console.error(`[automation] Could not release publishing lease for channel ${channelId}:`, error);
          });
        }
      }
    }
  } catch (error) {
    console.error('[automation] Scheduled channel scan failed:', error);
  } finally {
    startPangeCheckpointScan();
  }
}

export function triggerAutomationCycle() {
  const timezone = process.env.AUTOMATION_TIMEZONE?.trim() || DEFAULT_TIMEZONE;
  const startHour = Number(process.env.AUTOMATION_START_HOUR ?? DEFAULT_START_HOUR);
  return cycleGuard.run(() => runScheduledAutomation(timezone, startHour));
}

export function isAutomationSchedulingEnabled() {
  const configuredSchedule = process.env.AUTOMATION_CRON?.trim().toLowerCase();
  return configuredSchedule !== 'off' && configuredSchedule !== 'disabled';
}

export async function getAutomationDiagnostics(now = new Date()) {
  const timezone = process.env.AUTOMATION_TIMEZONE?.trim() || DEFAULT_TIMEZONE;
  const startHour = Number(process.env.AUTOMATION_START_HOUR ?? DEFAULT_START_HOUR);
  const today = getScheduleLocalDate(now, timezone);
  const channelIds = (await YouTubeCredential.distinct('channelId')).sort();
  if (!channelIds.length) {
    return [];
  }
  const [states, memories, pangeStates] = await Promise.all([
    AutomationScheduleState.find({ channelId: { $in: channelIds } })
      .select('channelId activeCycleDate lastSuccessfulCycleDate lastRunAt lastRunStatus lastRunStep lastRunError lastMissedReason nextRetryAt')
      .lean(),
    BrainMemory.find({ channelId: { $in: channelIds } })
      .select('channelId publishPrivacy')
      .lean(),
    PangeSystemState.find({ channelId: { $in: channelIds } })
      .select('channelId currentActiveLevel savedLevels activeExperiment mode lastCheckpointSummary bestUploadHourIST consecutiveFailures')
      .lean(),
  ]);
  const stateByChannel = new Map(states.map((state) => [state.channelId, state]));
  const memoryByChannel = new Map(memories.map((memory) => [memory.channelId, memory]));
  const pangeByChannel = new Map(pangeStates.map((state) => [state.channelId, state]));
  return Promise.all(channelIds.map(async (channelId) => {
    const state = stateByChannel.get(channelId);
    const pange = pangeByChannel.get(channelId);
    const channelStartHour = getPangeScheduledHourFromState(pange, startHour);
    const succeededToday = state?.lastSuccessfulCycleDate === today;
    const todayStatus = getTodayAutomationStatus(now, timezone, channelStartHour, today, state);
    const isOverdue = todayStatus === 'pending' || todayStatus === 'retrying';
    return {
      channelId,
      scheduledHourIST: channelStartHour,
      publishPrivacy: memoryByChannel.get(channelId)?.publishPrivacy ?? 'private',
      lastAutoUploadDate: state?.lastSuccessfulCycleDate || null,
      todayStatus,
      missedReason: isOverdue ? state?.lastMissedReason || getMissedRunReason(state, today) : null,
      lastMissedReason: state?.lastMissedReason || null,
      lastError: state?.lastRunError || null,
      lastRunAt: state?.lastRunAt || null,
      lastRunStatus: state?.lastRunStatus || 'idle',
      lastRunStep: state?.lastRunStep || '',
      nextRetryAt: state?.nextRetryAt || null,
      succeededToday,
      pangeSystem: {
        activeLevel: pange?.currentActiveLevel ?? 0,
        mode: pange?.mode ?? 'experimenting',
        savedLevelsCount: pange?.savedLevels?.length ?? 0,
        currentExperiment: pange?.activeExperiment ?? null,
        lastCheckpointSummary: pange?.lastCheckpointSummary ?? '',
        bestUploadHourIST: pange?.bestUploadHourIST ?? null,
        consecutiveFailures: pange?.consecutiveFailures ?? 0,
      },
    };
  }));
}

export function startAutomationScheduler() {
  const configuredSchedule = process.env.AUTOMATION_CRON?.trim();
  if (configuredSchedule?.toLowerCase() === 'off' || configuredSchedule?.toLowerCase() === 'disabled') {
    console.log('[automation] Scheduled publishing is disabled by AUTOMATION_CRON.');
    return null;
  }
  if (configuredSchedule && configuredSchedule !== DEFAULT_DAILY_SCHEDULE && configuredSchedule !== RETRY_SCHEDULE) {
    console.warn(
      `[automation] Ignoring legacy AUTOMATION_CRON="${configuredSchedule}"; using the configured daily start hour and 30-minute retries.`,
    );
  }

  const timezone = process.env.AUTOMATION_TIMEZONE?.trim() || DEFAULT_TIMEZONE;
  const startHour = Number(process.env.AUTOMATION_START_HOUR ?? DEFAULT_START_HOUR);
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
    console.error('[automation] Invalid AUTOMATION_START_HOUR. Scheduled publishing is disabled; set an hour from 0 to 23.');
    return null;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    console.error(
      `[automation] Invalid AUTOMATION_TIMEZONE "${timezone}". Scheduled publishing is disabled; set a valid IANA timezone such as "Asia/Kolkata".`,
    );
    return null;
  }

  const dailySchedule = `0 ${startHour} * * *`;
  scheduledTask = cron.schedule(dailySchedule, () => {
    triggerAutomationCycle();
  }, { timezone });
  retryTask = cron.schedule(RETRY_SCHEDULE, () => {
    triggerAutomationCycle();
  }, { timezone });
  console.log(
    `[automation] Public publishing starts daily at ${String(startHour).padStart(2, '0')}:00 in ${timezone} (scheduler: "${dailySchedule}"); retries run every 30 minutes until that cycle succeeds (retry scheduler: "${RETRY_SCHEDULE}").`,
  );
  startupCatchUpTimer = setTimeout(() => {
    startupCatchUpTimer = null;
    triggerAutomationCycle();
  }, 10_000);
  startupCatchUpTimer.unref();
  return scheduledTask;
}

export function stopAutomationScheduler() {
  scheduledTask?.stop();
  retryTask?.stop();
  if (startupCatchUpTimer) {
    clearTimeout(startupCatchUpTimer);
    startupCatchUpTimer = null;
  }
  scheduledTask = null;
  retryTask = null;
}
