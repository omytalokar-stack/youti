const RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 408, 429, 500, 502, 503, 504]);
const RETRYABLE_CODES = new Set([
  'ABORT_ERR',
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'INVALID_ARGUMENT',
  'DEADLINE_EXCEEDED',
  'INTERNAL',
  'NOT_FOUND',
  'RESOURCE_EXHAUSTED',
  'TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  'UNAVAILABLE',
]);
const KEY_FAILURE_STATUSES = new Set([401, 403, 429]);
const DEFAULT_TEXT_MODELS = Object.freeze([
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
]);
const DEPRECATED_GEMINI_3_CONFIG_KEYS = new Set([
  'temperature',
  'topP',
  'topK',
  'candidateCount',
]);
let nextKeyIndex = 0;

export function getGeminiTextModels() {
  const configuredModels = (process.env.GEMINI_TEXT_MODELS ?? '')
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean);
  if (!configuredModels.length) return [...DEFAULT_TEXT_MODELS];

  const uniqueModels = [...new Set(configuredModels)];
  if (
    uniqueModels.includes(DEFAULT_TEXT_MODELS[0]) &&
    uniqueModels.includes(DEFAULT_TEXT_MODELS[1])
  ) {
    return [
      DEFAULT_TEXT_MODELS[0],
      DEFAULT_TEXT_MODELS[1],
      ...uniqueModels.filter((model) => !DEFAULT_TEXT_MODELS.includes(model)),
    ];
  }
  return uniqueModels;
}

export function getGeminiApiKeys() {
  const keys = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
    process.env.GEMINI_API_KEY_4,
    process.env.GEMINI_API_KEY_5,
    ...(process.env.GEMINI_API_KEYS ?? '').split(','),
  ]
    .map((key) => key?.trim())
    .filter(Boolean);
  const uniqueKeys = [...new Set(keys)];
  if (uniqueKeys.length === 0) {
    throw new Error('Set GEMINI_API_KEY, GEMINI_API_KEY_2 through GEMINI_API_KEY_5, or GEMINI_API_KEYS in the backend environment.');
  }
  return uniqueKeys;
}

export function removeUndefinedConfigValues(value) {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined && item !== null)
      .map(removeUndefinedConfigValues);
  }
  if (
    value &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined && item !== null)
        .map(([key, item]) => [key, removeUndefinedConfigValues(item)]),
    );
  }
  return value;
}

export function normalizeGeminiGenerationConfig(config, model) {
  const normalized = removeUndefinedConfigValues(config);
  if (
    !normalized ||
    typeof normalized !== 'object' ||
    Array.isArray(normalized) ||
    !/^gemini-3\./iu.test(model)
  ) {
    return normalized;
  }
  return Object.fromEntries(
    Object.entries(normalized).filter(([key]) => !DEPRECATED_GEMINI_3_CONFIG_KEYS.has(key)),
  );
}

function getErrorCode(error) {
  if (!error || typeof error !== 'object') return '';
  const rawCode = error.code ?? error.status ?? '';
  if (typeof rawCode === 'number') {
    return new Map([
      [4, 'DEADLINE_EXCEEDED'],
      [8, 'RESOURCE_EXHAUSTED'],
      [13, 'INTERNAL'],
      [14, 'UNAVAILABLE'],
    ]).get(rawCode) ?? String(rawCode);
  }
  return String(rawCode).toUpperCase();
}

function getErrorStatus(error) {
  if (!error || typeof error !== 'object') return null;
  const rawStatus = error.status
    ?? error.statusCode
    ?? error.response?.status
    ?? (/^\d{3}$/u.test(String(error.code ?? '')) ? error.code : undefined);
  const status = Number(rawStatus);
  return Number.isInteger(status) ? status : null;
}

function getErrorMessage(error) {
  return error && typeof error === 'object' && typeof error.message === 'string'
    ? error.message.toUpperCase()
    : '';
}

export function getGeminiErrorStatus(error) {
  const status = getErrorStatus(error);
  if (status !== null) return status;
  switch (getErrorCode(error)) {
    case 'DEADLINE_EXCEEDED':
    case 'ETIMEDOUT':
    case 'TIMEOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'UND_ERR_HEADERS_TIMEOUT':
      return 504;
    case 'RESOURCE_EXHAUSTED':
      return 429;
    case 'UNAVAILABLE':
      return 503;
    default:
      return null;
  }
}

export function isRetryableGeminiError(error) {
  const code = getErrorCode(error);
  const status = getGeminiErrorStatus(error);
  const message = getErrorMessage(error);
  return (status !== null && RETRYABLE_STATUSES.has(status))
    || RETRYABLE_CODES.has(code)
    || /DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|UNAVAILABLE|TIMED?\s?OUT|NETWORK|FETCH FAILED|SOCKET HANG UP|CONNECTION RESET|CONNECTION REFUSED|DNS/u.test(message)
    || (error && typeof error === 'object' && error.cause
      ? isRetryableGeminiError(error.cause)
      : false);
}

export function shouldTryAnotherGeminiKey(error) {
  return isRetryableGeminiError(error);
}

function shouldRotateKeyFirst(error) {
  const code = getErrorCode(error);
  const status = getErrorStatus(error);
  return KEY_FAILURE_STATUSES.has(status)
    || code === 'RESOURCE_EXHAUSTED'
    || /RESOURCE_EXHAUSTED/.test(getErrorMessage(error));
}

function attemptKey(attempt) {
  return `${attempt.keyIndex}:${attempt.modelIndex}`;
}

function findNextAttempt(current, attempted, keys, models, axis) {
  const keyOffsets = axis === 'key'
    ? [...Array(keys.length - 1).keys()].map((offset) => offset + 1).concat(0)
    : [...Array(keys.length).keys()];
  const modelOffsets = axis === 'model'
    ? [...Array(models.length - 1).keys()].map((offset) => offset + 1).concat(0)
    : [...Array(models.length).keys()];
  const keyFirst = axis === 'key';
  const outerOffsets = keyFirst ? keyOffsets : modelOffsets;
  const innerOffsets = keyFirst ? modelOffsets : keyOffsets;
  for (const outerOffset of outerOffsets) {
    for (const innerOffset of innerOffsets) {
      const candidate = keyFirst
        ? {
            keyIndex: (current.keyIndex + outerOffset) % keys.length,
            modelIndex: (current.modelIndex + innerOffset) % models.length,
          }
        : {
            keyIndex: (current.keyIndex + innerOffset) % keys.length,
            modelIndex: (current.modelIndex + outerOffset) % models.length,
          };
      if (!attempted.has(attemptKey(candidate))) return candidate;
    }
  }
  return null;
}

export async function runGeminiWithFallback({
  models,
  invoke,
  apiKeys = getGeminiApiKeys(),
  validateResponse,
}) {
  if (!Array.isArray(models) || models.length === 0 || models.some((model) => !model)) {
    throw new Error('At least one Gemini model must be configured.');
  }
  if (!Array.isArray(apiKeys) || apiKeys.length === 0) {
    throw new Error('At least one Gemini API key must be configured.');
  }
  if (typeof invoke !== 'function') {
    throw new Error('A Gemini request function is required.');
  }
  const startKeyIndex = nextKeyIndex % apiKeys.length;
  nextKeyIndex = (startKeyIndex + 1) % apiKeys.length;
  let current = { keyIndex: startKeyIndex, modelIndex: 0 };
  const attempted = new Set();
  let lastError;

  for (let attemptNumber = 0; attemptNumber < apiKeys.length * models.length; attemptNumber += 1) {
    attempted.add(attemptKey(current));
    const model = models[current.modelIndex];
    try {
      const response = await invoke({
        apiKey: apiKeys[current.keyIndex],
        keyIndex: current.keyIndex,
        model,
      });
      let value = response;
      if (typeof validateResponse === 'function') {
        try {
          value = await validateResponse(response);
        } catch (validationError) {
          throw Object.assign(
            new Error(`Gemini response validation failed: ${validationError.message}`, {
              cause: validationError,
            }),
            { status: 503 },
          );
        }
      }
      return {
        model,
        keyIndex: current.keyIndex,
        value,
      };
    } catch (error) {
      lastError = error;
      if (!isRetryableGeminiError(error) || attemptNumber === apiKeys.length * models.length - 1) {
        throw error;
      }

      const preferredAxis = shouldRotateKeyFirst(error) ? 'key' : 'model';
      const nextAttempt = findNextAttempt(current, attempted, apiKeys, models, preferredAxis);
      if (!nextAttempt) throw error;
      console.warn(
        `[gemini] Key ${current.keyIndex + 1}, model ${model} failed${getErrorStatus(error) ? ` (${getErrorStatus(error)})` : ''}; trying key ${nextAttempt.keyIndex + 1}, model ${models[nextAttempt.modelIndex]}.`,
      );
      current = nextAttempt;
    }
  }

  throw lastError ?? new Error('Gemini request failed without a provider response.');
}
