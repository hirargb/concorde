import { DurableObject, RpcTarget, WorkerEntrypoint, env as globalEnv } from "cloudflare:workers";
export class Custom extends Error {
  extra = 1;
  constructor(m: string) {
    super(m);
    this.name = "Custom";
  }
}
class Plain {
  x = 1;
}
class Counter extends RpcTarget {
  n = 0;
  up() {
    return ++this.n;
  }
  get value() {
    return this.n;
  }
}
export const batches: any[] = [];
export class Room extends DurableObject<any> {
  created = 0;
  field = "own";
  alarms: any[] = [];
  constructor(ctx: any, env: any) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.created = ((await ctx.storage.get("created")) ?? 0) + 1;
      await ctx.storage.put("created", this.created);
    });
  }
  get size() {
    return 42;
  }
  async add(n: number) {
    const v = ((await this.ctx.storage.get<number>("n")) ?? 0) + n;
    await this.ctx.storage.put("n", v);
    return v;
  }
  slowAdd = 1;
  sync(a: any) {
    a.changed = true;
    return { a, when: new Date(5), map: new Map([[1, 2]]) };
  }
  custom() {
    throw new Custom("mine");
  }
  text() {
    throw "just text";
  }
  object() {
    throw { a: 1 };
  }
  dom() {
    throw new DOMException("dom", "AbortError");
  }
  cause() {
    throw new TypeError("outer", { cause: new Error("inner") });
  }
  plainClass() {
    return new Plain();
  }
  counter() {
    return new Counter();
  }
  nested() {
    return { deep: { up: () => 7 }, list: [1] };
  }
  echo(x: any) {
    return x;
  }
  response() {
    return new Response("body", { status: 201 });
  }
  async callBack(f: any) {
    return (await f(2)) + 1;
  }
  nothing() {}
  _private() {
    return "p";
  }
  async block() {
    await this.ctx.blockConcurrencyWhile(async () => {
      throw new Error("blocked");
    });
  }
  async fail() {
    throw new RangeError("bad range");
  }
  notCloneable() {
    return { f: Symbol("x") };
  }
  func() {
    return (x: number) => x * 2;
  }
  me() {
    return [this.ctx.id.toString().length, this.ctx.id.name ?? null, typeof this.env.KV];
  }
  async alarm(info: any) {
    this.alarms.push(info ? { ...info } : null);
    await this.ctx.storage.put("alarmed", true);
  }
  async race() {
    const n = (await this.ctx.storage.get<number>("r")) ?? 0;
    await Promise.resolve();
    await this.ctx.storage.put("r", n + 1);
    return n + 1;
  }
}
export class Old {
  constructor(
    readonly state: any,
    readonly env: any,
  ) {}
  async fetch(r: Request) {
    return new Response(r.method + new URL(r.url).pathname + (await r.text()));
  }
  hidden() {
    return 1;
  }
}
export default {
  async fetch(request: Request, env: any, ctx: any) {
    const { pathname } = new URL(request.url);
    if (pathname === "/env")
      return Response.json([globalEnv.KV !== undefined, typeof globalEnv.ROOM]);
    return new Response("ok");
  },
  async queue(batch: any, env: any, ctx: any) {
    batches.push([
      batch.queue,
      batch.messages.map((m: any) => [
        typeof m.id,
        m.id.length,
        m.timestamp instanceof Date,
        m.attempts,
        m.body,
      ]),
    ]);
    for (const m of batch.messages) {
      if (m.body === "bad") m.retry();
      if (m.body === "throw" && batch.queue === "jobs") throw new Error("consumer failed");
    }
  },
  async scheduled(controller: any, env: any, ctx: any) {
    await env.KV.put("cron", controller.cron + "|" + controller.scheduledTime);
  },
};
