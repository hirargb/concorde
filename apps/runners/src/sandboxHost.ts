import { request, requestDeletion, type RequestOptions } from "./request.ts";

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A cold start of a virtual machine can take minutes on a full host. */
const CREATE_MS = 280_000;
const ANSWER_MS = 30_000;

/** The HTTP interface of the program that makes virtual machines on a server. */
export class SandboxHost {
  readonly #url: string;
  readonly #headers: Readonly<Record<string, string>>;

  constructor(url: string, token: string) {
    this.#url = url;
    this.#headers = { authorization: `Bearer ${token}` };
  }

  /** The caller chooses the id, so it can record it first and always clean up. */
  async create(id: string): Promise<void> {
    await this.#send("/v1/sandboxes", {
      method: "POST",
      body: JSON.stringify({ id }),
      timeoutMs: CREATE_MS,
    });
  }

  async run(id: string, command: string, timeoutSeconds: number): Promise<CommandResult> {
    const answer = await this.#send(`/v1/sandboxes/${id}/exec`, {
      method: "POST",
      body: JSON.stringify({ command, timeout_s: timeoutSeconds }),
      timeoutMs: timeoutSeconds * 1_000 + ANSWER_MS,
    });
    const { exit_code: exitCode, stdout, stderr } = JSON.parse(answer);
    return { exitCode, stdout, stderr };
  }

  async write(id: string, file: string, text: string): Promise<void> {
    await this.#send(this.#file(id, file), { method: "PUT", body: text, timeoutMs: ANSWER_MS });
  }

  async read(id: string, file: string): Promise<string> {
    return this.#send(this.#file(id, file), { timeoutMs: ANSWER_MS });
  }

  async delete(id: string): Promise<void> {
    await requestDeletion(`${this.#url}/v1/sandboxes/${id}`, {
      headers: this.#headers,
      timeoutMs: ANSWER_MS,
    });
  }

  #file(id: string, file: string): string {
    return `/v1/sandboxes/${id}/files?path=${encodeURIComponent(file)}`;
  }

  #send(path: string, options: Omit<RequestOptions, "headers">): Promise<string> {
    return request(this.#url + path, { ...options, headers: this.#headers });
  }
}
