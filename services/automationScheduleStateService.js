import AutomationScheduleState from '../models/AutomationScheduleState.js';

function localDateParts(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

function getLocalDate({ year, month, day }) {
  return `${year}-${month}-${day}`;
}

export function getScheduleLocalDate(now, timezone) {
  return getLocalDate(localDateParts(now, timezone));
}

export function getScheduleCycleDate(now, timezone, startHour, activeCycleDate, lastSuccessfulCycleDate) {
  const parts = localDateParts(now, timezone);
  const today = getLocalDate(parts);
  if (Number(parts.hour) >= startHour) {
    return today;
  }
  if (activeCycleDate && activeCycleDate !== lastSuccessfulCycleDate) {
    return activeCycleDate;
  }
  return null;
}

export function getMissedRunReason(state, cycleDate) {
  if (state?.lastRunStatus === 'failed' && state.lastRunError) {
    const failedStep = state.lastRunStep ? ` during ${state.lastRunStep}` : '';
    return `The previous attempt${failedStep} failed: ${state.lastRunError}`;
  }
  if (state?.lastRunStatus === 'running') {
    const runningStep = state.lastRunStep ? ` at ${state.lastRunStep}` : '';
    return `The previous attempt was left running${runningStep} without recording success.`;
  }
  return `No attempt was recorded for scheduled cycle ${cycleDate}; the instance may have been asleep/offline or no external trigger reached it.`;
}

export function getTodayAutomationStatus(now, timezone, startHour, today, state) {
  if (state?.lastSuccessfulCycleDate === today) {
    return 'uploaded';
  }
  const currentHour = Number(localDateParts(now, timezone).hour);
  if (currentHour < startHour) {
    return 'scheduled';
  }
  if (state?.lastRunStatus === 'running'
    || (state?.lastRunStatus === 'failed' && state.activeCycleDate === today)) {
    return 'retrying';
  }
  return 'pending';
}

export async function markScheduleCycleSuccessful(channelId, cycleDate) {
  return AutomationScheduleState.findOneAndUpdate(
    { channelId },
    {
      $set: {
        activeCycleDate: cycleDate,
        lastSuccessfulCycleDate: cycleDate,
        nextRetryAt: null,
      },
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  );
}

export async function recordAutomationRun(channelId, {
  status,
  step = '',
  error = '',
  cycleDate,
  lastMissedReason,
  nextRetryAt,
}) {
  const safeError = String(error)
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/("?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)"?\s*:\s*"?)[^"\s,}]+/gi, '$1[REDACTED]')
    .slice(0, 1000);
  const $set = {
    lastRunAt: new Date(),
    lastRunStatus: status,
    lastRunStep: step,
    lastRunError: safeError,
  };
  if (cycleDate) {
    $set.activeCycleDate = cycleDate;
  }
  if (lastMissedReason !== undefined) {
    $set.lastMissedReason = lastMissedReason;
  }
  if (nextRetryAt !== undefined) {
    $set.nextRetryAt = nextRetryAt;
  }
  return AutomationScheduleState.findOneAndUpdate(
    { channelId },
    { $set },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  );
}

export async function markManualPublishAsScheduledSuccess(channelId, now = new Date()) {
  const timezone = process.env.AUTOMATION_TIMEZONE?.trim() || 'Asia/Kolkata';
  const startHour = Number(process.env.AUTOMATION_START_HOUR ?? 16);
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
    throw new Error('Cannot update scheduled cycle after manual publish: AUTOMATION_START_HOUR must be an hour from 0 to 23.');
  }
  const state = await AutomationScheduleState.findOne({ channelId });
  const cycleDate = getScheduleCycleDate(
    now,
    timezone,
    startHour,
    state?.activeCycleDate,
    state?.lastSuccessfulCycleDate,
  );
  if (!cycleDate || state?.lastSuccessfulCycleDate === cycleDate) {
    return false;
  }
  await markScheduleCycleSuccessful(channelId, cycleDate);
  return true;
}
