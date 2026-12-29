/** An answer that says no. The status tells the caller if another try can help. */
export class RequestError extends Error {
  override readonly name = "RequestError";
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface RequestOptions {
  readonly method?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
}

/** Sends a request and gives the text of the answer. The error never has the headers in it. */
export async function request(url: string, options: RequestOptions): Promise<string> {
  const { method = "GET", headers, body, timeoutMs } = options;
  const response = await fetch(url, {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    ...(body !== undefined && { body }),
  });
  const text = await response.text();
  if (response.ok) return text;
  const { pathname } = new URL(url);
  throw new RequestError(
    response.status,
    `${method} ${pathname}: ${response.status} ${text.slice(0, 300)}`,
  );
}

/** Deletes something that may already be gone. */
export async function requestDeletion(url: string, options: RequestOptions): Promise<void> {
  try {
    await request(url, { ...options, method: "DELETE" });
  } catch (error) {
    if (!(error instanceof RequestError && error.status === 404)) throw error;
  }
}
