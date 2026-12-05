import { call } from "./api";
import type { Json } from "./relay-types";
import { deviceKey } from "./workbench-state";

interface GoalRead { session: object; revision: number; promise: Promise<Json> }
interface GoalState { revision: number; read?: GoalRead }

export class ThreadGoals {
  private readonly states = new Map<string, GoalState>();

  constructor(private readonly cache: {
    read: (key: string) => Json | undefined;
    write: (key: string, goal: Json | null) => void;
    readySession: (key: string) => object | undefined;
  }) {}

  forget(keys: string[]) {
    for (const key of keys) this.states.delete(key);
  }

  observe(key: string, goal: Json | null) {
    if (!this.cache.read(key)) return;
    this.state(key).revision++;
    this.cache.write(key, goal);
  }

  prepareChange(device: string, id: string) {
    const key = deviceKey(device, id);
    const state = this.state(key);
    const revision = state.revision;
    return (goal: Json | null) => {
      if (this.states.get(key) === state) {
        if (state.revision === revision) this.observe(key, goal);
      } else if (this.cache.readySession(key)) {
        // 新缓存可能已有在途读取。保存成功后重新向执行端取值。
        this.state(key).revision++;
        void this.load(device, id).catch(() => {});
      }
    };
  }

  readonly load = async (device: string, id: string): Promise<Json> => {
    const key = deviceKey(device, id);
    const session = this.cache.readySession(key);
    if (!session) throw new Error("请先接续会话再读取目标");
    const state = this.state(key);
    const revision = state.revision;
    if (state.read?.session === session && state.read.revision === revision) return state.read.promise;

    const promise = call(device, "thread/goal/get", { threadId: id }).then(result => {
      if (this.cache.readySession(key) !== session) throw new Error("会话状态已变化，请重新打开目标");
      if (state.revision !== revision) return { goal: this.cache.read(key)?.goal ?? null };
      const goal = result.goal ?? null;
      this.cache.write(key, goal);
      return { goal };
    }).finally(() => {
      if (state.read?.promise === promise) delete state.read;
    });
    state.read = { session, revision, promise };
    return promise;
  };

  private state(key: string) {
    let state = this.states.get(key);
    if (!state) {
      state = { revision: 0 };
      this.states.set(key, state);
    }
    return state;
  }
}
