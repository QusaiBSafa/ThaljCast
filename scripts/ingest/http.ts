export const BACKOFF_MS = [30_000, 60_000, 120_000];
const REQUEST_TIMEOUT_MS = 120_000;

export interface HttpDeps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
}

export const realHttp: HttpDeps = {
  fetch: (input, init) => fetch(input, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function retryable(status: number): boolean {
  return status === 429 || status >= 500;
}

/** GET a JSON document. Retries network errors, 429 and 5xx with the given backoff; other 4xx fail at once. */
export async function getJson(url: string, deps: HttpDeps, backoffMs: number[] = BACKOFF_MS): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    let failure: Error;
    try {
      const res = await deps.fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (res.ok) return await res.json();
      const body = (await res.text().catch(() => "")).slice(0, 200);
      failure = new HttpError(res.status, `HTTP ${res.status}: ${body}`);
      if (!retryable(res.status)) throw failure;
    } catch (err) {
      if (err instanceof HttpError && !retryable(err.status)) throw err;
      failure = err instanceof Error ? err : new Error(String(err));
    }
    if (attempt >= backoffMs.length) throw failure;
    console.warn(`request failed (${failure.message}); retrying in ${backoffMs[attempt] / 1000} s`);
    await deps.sleep(backoffMs[attempt]);
  }
}
