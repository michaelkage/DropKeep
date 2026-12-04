export const PRIMARY_TEXT_MODEL = 'gemini-4-hydrogen';
export const FALLBACK_TEXT_MODEL = 'gemini-3.1-flash-lite';
export const PRIMARY_EMBEDDING_MODEL = 'gemini-embedding-001';

export interface ParsedGeminiError {
  httpStatus: number;
  grpcStatus: string;
  rawMessage: string;
  userMessage: string;
  retryable: boolean;
  shouldFallbackModel: boolean;
  retryAfterSec?: number;
}

const RETRYABLE_HTTP = new Set([408, 429, 500, 502, 503, 504]);
const FALLBACK_HTTP = new Set([404, 429, 503, 504]);

function tryExtractNestedError(input: string): {
  code?: number;
  message?: string;
  status?: string;
  retryDelaySec?: number;
} | null {
  const start = input.indexOf('{');
  const end = input.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(input.slice(start, end + 1)) as {
      error?: {
        code?: number;
        message?: string;
        status?: string;
        details?: Array<{ retryDelay?: string }>;
      };
      code?: number;
      message?: string;
      status?: string;
    };
    const inner = parsed.error ?? parsed;
    let retryDelaySec: number | undefined;
    const details = parsed.error?.details;
    if (Array.isArray(details)) {
      for (const d of details) {
        if (typeof d?.retryDelay === 'string') {
          const m = /^(\d+(?:\.\d+)?)s$/i.exec(d.retryDelay.trim());
          if (m) retryDelaySec = Math.ceil(Number(m[1]));
        }
      }
    }
    return {
      code: typeof inner.code === 'number' ? inner.code : undefined,
      message: typeof inner.message === 'string' ? inner.message : undefined,
      status: typeof inner.status === 'string' ? inner.status : undefined,
      retryDelaySec,
    };
  } catch {
    return null;
  }
}

export function parseRetryAfterSeconds(headerVal: string | null | undefined): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  const num = Number(trimmed);
  if (Number.isFinite(num) && num >= 0) {
    return Math.ceil(num);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = Math.ceil((dateMs - Date.now()) / 1000);
    return delta > 0 ? delta : 1;
  }
  return undefined;
}

export function parseGeminiError(err: unknown, overrideStatus?: number): ParsedGeminiError {
  const obj = (typeof err === 'object' && err !== null ? err : {}) as {
    status?: number;
    statusCode?: number;
    code?: number | string;
    message?: string;
    error?: unknown;
    retryAfterSec?: number;
  };

  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof obj.message === 'string'
      ? obj.message
      : typeof err === 'string'
      ? err
      : 'Unexpected AI request error.';

  const nested = tryExtractNestedError(rawMessage);

  let httpStatus =
    (typeof overrideStatus === 'number' && overrideStatus >= 400 ? overrideStatus : undefined) ??
    (typeof obj.status === 'number' && obj.status >= 400 ? obj.status : undefined) ??
    (typeof obj.statusCode === 'number' && obj.statusCode >= 400 ? obj.statusCode : undefined) ??
    (typeof obj.code === 'number' && obj.code >= 400 ? obj.code : undefined) ??
    (typeof nested?.code === 'number' && nested.code >= 400 ? nested.code : undefined) ??
    0;

  let grpcStatus =
    nested?.status ||
    (typeof obj.status === 'string' ? obj.status : '') ||
    '';

  const combinedLower = `${rawMessage} ${nested?.message || ''} ${grpcStatus}`.toLowerCase();

  if (!httpStatus) {
    if (/\b503\b|unavailable|high demand|overloaded|service unavailable/.test(combinedLower)) {
      httpStatus = 503;
      if (!grpcStatus) grpcStatus = 'UNAVAILABLE';
    } else if (/\b429\b|resource_exhausted|quota|rate limit|too many requests/.test(combinedLower)) {
      httpStatus = 429;
      if (!grpcStatus) grpcStatus = 'RESOURCE_EXHAUSTED';
    } else if (/\b504\b|deadline_exceeded|timed out|timeout/.test(combinedLower)) {
      httpStatus = 504;
      if (!grpcStatus) grpcStatus = 'DEADLINE_EXCEEDED';
    } else if (/\b502\b|bad gateway/.test(combinedLower)) {
      httpStatus = 502;
    } else if (/\b403\b|permission_denied/.test(combinedLower)) {
      httpStatus = 403;
      if (!grpcStatus) grpcStatus = 'PERMISSION_DENIED';
    } else if (/\b401\b|unauthenticated|invalid.*pin/.test(combinedLower)) {
      httpStatus = 401;
    } else if (/\b404\b|not_found|model.*not found|is not supported/.test(combinedLower)) {
      httpStatus = 404;
      if (!grpcStatus) grpcStatus = 'NOT_FOUND';
    } else if (/\b400\b|api_key_invalid|invalid_argument/.test(combinedLower)) {
      httpStatus = 400;
    } else {
      httpStatus = 500;
    }
  }

  const networkTransient =
    /econnreset|etimedout|eai_again|fetch failed|networkerror|failed to fetch|socket hang up|aborted/.test(
      combinedLower
    );

  const retryable =
    RETRYABLE_HTTP.has(httpStatus) ||
    /unavailable|resource_exhausted|deadline_exceeded|high demand|overloaded/.test(combinedLower) ||
    networkTransient;

  const shouldFallbackModel =
    FALLBACK_HTTP.has(httpStatus) ||
    /unavailable|resource_exhausted|not_found|high demand|overloaded|model.*not.*found/.test(combinedLower);

  const retryAfterSec =
    obj.retryAfterSec ??
    nested?.retryDelaySec ??
    (httpStatus === 429 ? 10 : httpStatus === 503 || httpStatus === 504 ? 5 : undefined);

  let userMessage: string;
  if (httpStatus === 503 || grpcStatus === 'UNAVAILABLE' || /high demand/.test(combinedLower)) {
    userMessage =
      'Gemini is temporarily experiencing high demand (503). Automatic retries completed — please try again in a few seconds.';
  } else if (httpStatus === 429 || grpcStatus === 'RESOURCE_EXHAUSTED') {
    userMessage =
      'Gemini quota or rate limit reached (429). Wait a few seconds before retrying, or verify your tier in Settings > Secrets.';
  } else if (httpStatus === 504 || grpcStatus === 'DEADLINE_EXCEEDED') {
    userMessage = 'Gemini timed out waiting for a response (504). Please retry.';
  } else if (httpStatus === 401 || httpStatus === 403 || /api_key_invalid|permission_denied/.test(combinedLower)) {
    userMessage =
      nested?.message ||
      'AI request was rejected due to missing permissions or invalid API key/PIN. Check Settings > Secrets.';
  } else if (httpStatus === 404) {
    userMessage = nested?.message || 'Requested Gemini model was not found (404).';
  } else if (networkTransient) {
    userMessage = 'Temporary network error reaching Gemini. Please retry.';
  } else {
    userMessage = nested?.message || rawMessage;
  }

  return {
    httpStatus,
    grpcStatus: grpcStatus || (httpStatus === 503 ? 'UNAVAILABLE' : httpStatus === 429 ? 'RESOURCE_EXHAUSTED' : 'ERROR'),
    rawMessage,
    userMessage,
    retryable,
    shouldFallbackModel,
    retryAfterSec,
  };
}

export function getTextModelChain(preferredModel?: string): string[] {
  const seen = new Set<string>();
  const chain: string[] = [];
  for (const m of [preferredModel?.trim(), PRIMARY_TEXT_MODEL, FALLBACK_TEXT_MODEL]) {
    if (m && !seen.has(m)) {
      seen.add(m);
      chain.push(m);
    }
  }
  return chain;
}

export async function withModelRetryAndFallback<T>(options: {
  models: string[];
  invoke: (model: string, attempt: number) => Promise<T>;
  maxAttemptsPerModel?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { model: string; attempt: number; delayMs: number; parsed: ParsedGeminiError }) => void;
}): Promise<{ result: T; modelUsed: string; attempts: number }> {
  const {
    models,
    invoke,
    maxAttemptsPerModel = 3,
    baseDelayMs = 550,
    maxDelayMs = 6000,
    signal,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    onRetry,
  } = options;

  let lastErr: unknown;
  let totalAttempts = 0;

  for (let mIdx = 0; mIdx < models.length; mIdx++) {
    const model = models[mIdx];
    const hasNextModel = mIdx < models.length - 1;
    const attemptsForThisModel = mIdx === 0 ? maxAttemptsPerModel : Math.min(2, maxAttemptsPerModel);

    for (let attempt = 1; attempt <= attemptsForThisModel; attempt++) {
      if (signal?.aborted) {
        throw new Error('Request aborted.');
      }
      totalAttempts += 1;
      try {
        const result = await invoke(model, attempt);
        return { result, modelUsed: model, attempts: totalAttempts };
      } catch (err) {
        lastErr = err;
        const parsed = parseGeminiError(err);

        // Non-retryable client/input error (unless 404 model missing & we have a fallback model)
        if (!parsed.retryable && !(parsed.httpStatus === 404 && hasNextModel)) {
          throw err;
        }

        const isLastAttemptOnModel = attempt >= attemptsForThisModel;
        if (isLastAttemptOnModel) {
          if (hasNextModel && parsed.shouldFallbackModel) {
            break;
          }
          throw err;
        }

        // Exponential backoff with full jitter, honoring Retry-After when reasonable
        const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
        const jitter = Math.floor(Math.random() * 250);
        const hintedMs =
          typeof parsed.retryAfterSec === 'number' && parsed.retryAfterSec > 0
            ? Math.min(maxDelayMs, parsed.retryAfterSec * 1000)
            : 0;
        const delayMs = Math.max(expDelay + jitter, hintedMs ? Math.min(hintedMs, 2500) : 0);

        onRetry?.({ model, attempt, delayMs, parsed });
        await sleep(delayMs);
      }
    }
  }

  throw lastErr;
}
