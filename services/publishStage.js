export async function runAutomationStage(stage, operation, workflow = 'publish') {
  try {
    return await operation();
  } catch (cause) {
    const originalError = cause instanceof Error ? cause : new Error(String(cause));
    const error = new Error(originalError.message, { cause: originalError });
    error.publishStage = stage;
    error.pipeline = workflow;
    const workflowLabel = workflow === 'preview' ? 'preview' : 'publishing';
    if (Number.isInteger(originalError.statusCode)) {
      error.statusCode = originalError.statusCode;
    }

    if (typeof originalError.publicMessage === 'string') {
      error.publicMessage = `${originalError.publicMessage} (${workflowLabel} stage: ${stage})`;
    } else if (Number.isInteger(error.statusCode) && error.statusCode < 500) {
      error.publicMessage = originalError.message;
    } else if (workflow === 'preview') {
      error.publicMessage = `Video preview failed during ${stage}. Check backend logs for details.`;
    } else if (
      stage === 'saving-upload-record' ||
      stage === 'saving-channel-memory' ||
      stage === 'cleaning-temporary-files'
    ) {
      error.publicMessage = `YouTube may already have accepted the video, but saving its app record failed during ${stage}. Check YouTube before retrying.`;
    } else {
      error.publicMessage = `Short publishing failed during ${stage}. Check backend logs for details before retrying.`;
    }
    throw error;
  }
}

export function runPublishStage(stage, operation) {
  return runAutomationStage(stage, operation, 'publish');
}

export function runPreviewStage(stage, operation) {
  return runAutomationStage(stage, operation, 'preview');
}
