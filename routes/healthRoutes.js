import { Router } from 'express';
import AutomationScheduleState from '../models/AutomationScheduleState.js';
import {
  getAutomationDiagnostics,
  isAutomationSchedulingEnabled,
  triggerAutomationCycle,
  triggerPangeCheckpointScan,
} from '../services/schedulerService.js';

const router = Router();

function sendLiveStatus(req, res) {
  setImmediate(() => {
    if (isAutomationSchedulingEnabled()) {
      triggerAutomationCycle();
    }
  });
  return res.status(200).json({ status: 'ok' });
}

router.get('/health/live', sendLiveStatus);
router.head('/health/live', sendLiveStatus);

router.get('/health', async (req, res, next) => {
  try {
    if (isAutomationSchedulingEnabled()) {
      triggerAutomationCycle();
    }
    triggerPangeCheckpointScan();
    const [latestRun] = await AutomationScheduleState.find({ lastRunAt: { $ne: null } })
      .select('channelId lastRunAt lastRunStatus lastRunStep lastRunError')
      .sort({ lastRunAt: -1 })
      .limit(1)
      .lean();
    const channels = await getAutomationDiagnostics();
    return res.status(200).json({
      status: 'ok',
      uptime: process.uptime(),
      automation: {
        ...(latestRun
          ? {
              channelId: latestRun.channelId,
              lastRunAt: latestRun.lastRunAt,
              status: latestRun.lastRunStatus,
              step: latestRun.lastRunStep,
              error: latestRun.lastRunError,
            }
          : {}),
        channels,
      },
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
