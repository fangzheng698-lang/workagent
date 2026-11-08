/**
 * 内存 CredentialStore —— 让 Cerebro 的模型凭据只活在进程内。
 *
 * ## 为什么不用默认的文件 store
 *
 * 默认实现（auth.json + mkdir 锁）在本机实测有两个硬问题：
 *
 *   1. **锁不释放**：`ModelRuntime.create()` 内部读凭据时会建
 *      `auth.json.lock` 目录，进程还没正常退出就留下空目录，下次启动
 *      直接 `EEXIST` 失败。表现为「第一次能跑，之后一直报凭据读不了」。
 *
 *   2. **污染用户环境**：写入 `~/.pi/agent/auth.json` 会改掉用户自己用
 *      `pi auth` 配的凭据。Cerebro 是独立应用，不该有这个副作用。
 *
 * 我们的凭据来源是环境变量 / .env.local（网关 key），本来就不需要持久化：
 * 每次启动从配置读，进程退出即消失。这同时也避免了"key 落盘"的风险。
 */

import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

export class MemoryCredentialStore implements CredentialStore {
  private readonly store = new Map<string, Credential>();

  async read(providerId: string): Promise<Credential | undefined> {
    return this.store.get(providerId);
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return [...this.store.entries()].map(([providerId, c]) => ({
      providerId,
      type: c.type,
    })) as CredentialInfo[];
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    const next = await fn(this.store.get(providerId));
    if (next === undefined) return this.store.get(providerId);
    this.store.set(providerId, next);
    return next;
  }

  async delete(providerId: string): Promise<void> {
    this.store.delete(providerId);
  }
}
