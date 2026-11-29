const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function retryWithBackoff(
  operation,
  {
    maxAttempts,
    delayMs,
    shouldRetry,
    sleep = wait,
    onRetry = () => {},
  },
) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (!shouldRetry(error) || attempt === maxAttempts) {
        throw error;
      }
      await onRetry({ attempt, nextAttempt: attempt + 1, maxAttempts, error });
      await sleep(delayMs);
    }
  }
  throw lastError ?? new Error('Retry operation failed without an error.');
}
