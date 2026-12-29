import { describeError } from "#shared/errors";

/** The part of the Model Context Protocol that a server with tools needs, as JSON-RPC messages. */
export interface Message {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: object;
  /** Rejects with an ArgumentError when the arguments are wrong. */
  readonly call: (
    given: Readonly<Record<string, unknown>>,
    cancelled: AbortSignal,
  ) => Promise<{ readonly ok: boolean; readonly text: string }>;
}

/** The agent gave wrong arguments. It gets the message and can try again. */
export class ArgumentError extends Error {
  override readonly name = "ArgumentError";
}

/** In these versions, a client starts with `initialize`. The newest is the first. */
const SESSION_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/** In these versions, there is no start, and each request names its version. */
const REQUEST_VERSIONS = ["2026-07-28"];
const PREFIX = "io.modelcontextprotocol/";
const CODES = { parse: -32700, method: -32601, params: -32602, version: -32022, fault: -32603 };
const TOOLS_VALID_MS = 3_600_000;

class ProtocolError extends Error {
  readonly code: number;
  readonly data: object | undefined;

  constructor(code: number, message: string, data?: object) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export interface AgentServerOptions {
  readonly name: string;
  readonly version: string;
  readonly instructions: string;
  readonly tools: readonly Tool[];
}

const asObject = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};

/** Answers the messages of one client. */
export class AgentServer {
  readonly #options: AgentServerOptions;
  readonly #running = new Map<string | number, AbortController>();

  constructor(options: AgentServerOptions) {
    this.#options = options;
  }

  /** Null when the message gets no answer: a notification, or a request that was cancelled. */
  async answer(line: string): Promise<object | null> {
    let message: Message;
    try {
      message = JSON.parse(line);
    } catch {
      return failure(null, new ProtocolError(CODES.parse, "this line is not JSON"));
    }
    const { id, method, params = {} } = message;
    if (id === undefined || id === null) {
      if (method === "notifications/cancelled") this.#cancel(params["requestId"]);
      return null;
    }
    // An answer to a request of this server. It never sends one.
    if (method === undefined) return null;
    const controller = new AbortController();
    this.#running.set(id, controller);
    try {
      const result = await this.#handle(method, params, controller.signal);
      return controller.signal.aborted ? null : { jsonrpc: "2.0", id, result };
    } catch (error) {
      const known = error instanceof ProtocolError;
      return failure(id, known ? error : new ProtocolError(CODES.fault, describeError(error)));
    } finally {
      this.#running.delete(id);
    }
  }

  /** Stops all work, for example when the client is gone. */
  close(): void {
    for (const controller of this.#running.values()) controller.abort();
  }

  #cancel(id: unknown): void {
    if (typeof id === "string" || typeof id === "number") this.#running.get(id)?.abort();
  }

  async #handle(
    method: string,
    params: Readonly<Record<string, unknown>>,
    cancelled: AbortSignal,
  ): Promise<object> {
    const { name, version, instructions, tools } = this.#options;
    const serverInfo = { name, version };
    const capabilities = { tools: {} };
    const meta = asObject(params["_meta"]);
    const requested = meta[`${PREFIX}protocolVersion`];
    if (method === "initialize") {
      const wanted = String(params["protocolVersion"]);
      const protocolVersion = SESSION_VERSIONS.includes(wanted) ? wanted : SESSION_VERSIONS[0];
      return { protocolVersion, capabilities, serverInfo, instructions };
    }
    const isModern = requested !== undefined || method === "server/discover";
    if (isModern) checkRequest(requested, meta);
    const complete = (result: object, isCacheable = true) => ({
      ...result,
      ...(isModern && { resultType: "complete", _meta: { [`${PREFIX}serverInfo`]: serverInfo } }),
      ...(isModern && isCacheable && { ttlMs: TOOLS_VALID_MS, cacheScope: "public" }),
    });
    switch (method) {
      case "server/discover":
        return complete({ supportedVersions: REQUEST_VERSIONS, capabilities, instructions });
      case "ping":
        return complete({}, false);
      case "tools/list":
        return complete({ tools: tools.map(({ call: _call, ...description }) => description) });
      case "tools/call": {
        const tool = tools.find((candidate) => candidate.name === params["name"]);
        if (!tool) throw new ProtocolError(CODES.params, `no such tool: ${params["name"]}`);
        const { ok, text } = await callTool(tool, asObject(params["arguments"]), cancelled);
        return complete({ content: [{ type: "text", text }], isError: !ok }, false);
      }
      default:
        throw new ProtocolError(CODES.method, `no such method: ${method}`);
    }
  }
}

function checkRequest(requested: unknown, meta: Readonly<Record<string, unknown>>): void {
  if (typeof requested !== "string") {
    throw new ProtocolError(CODES.params, "the request does not name its protocol version");
  }
  if (!REQUEST_VERSIONS.includes(requested)) {
    const data = { supported: REQUEST_VERSIONS, requested };
    throw new ProtocolError(CODES.version, "Unsupported protocol version", data);
  }
  if (typeof meta[`${PREFIX}clientCapabilities`] !== "object") {
    throw new ProtocolError(CODES.params, "the request does not name the client's capabilities");
  }
}

async function callTool(...[tool, given, cancelled]: [Tool, ...Parameters<Tool["call"]>]) {
  try {
    return await tool.call(given, cancelled);
  } catch (error) {
    if (!(error instanceof ArgumentError)) throw error;
    return { ok: false, text: error.message };
  }
}

const failure = (id: string | number | null, { code, message, data }: ProtocolError) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message, ...(data && { data }) },
});
