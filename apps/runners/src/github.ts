import { request, requestDeletion } from "./request.ts";

export interface Registration {
  readonly runnerId: number;
  /** A secret that lets one process take one job. */
  readonly jitConfig: string;
}

const ANSWER_MS = 30_000;
/** Runners of a repository without an organization are all in this group. */
const DEFAULT_GROUP = 1;

/** Registers runners that take one job and are then removed by GitHub. */
export class GitHub {
  readonly #url: string;
  readonly #headers: Readonly<Record<string, string>>;

  constructor(url: string, token: string) {
    this.#url = url;
    this.#headers = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "concorde",
      "x-github-api-version": "2022-11-28",
    };
  }

  async register(
    repository: string,
    name: string,
    labels: readonly string[],
  ): Promise<Registration> {
    const answer = await request(this.#runners(repository, "generate-jitconfig"), {
      method: "POST",
      headers: this.#headers,
      body: JSON.stringify({ name, labels, runner_group_id: DEFAULT_GROUP }),
      timeoutMs: ANSWER_MS,
    });
    const { runner, encoded_jit_config: jitConfig } = JSON.parse(answer);
    return { runnerId: runner.id, jitConfig };
  }

  async remove(repository: string, runnerId: number): Promise<void> {
    await requestDeletion(this.#runners(repository, String(runnerId)), {
      headers: this.#headers,
      timeoutMs: ANSWER_MS,
    });
  }

  #runners(repository: string, path: string): string {
    return `${this.#url}/repos/${repository}/actions/runners/${path}`;
  }
}
