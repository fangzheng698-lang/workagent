/**
 * 工作图。节点只有 goal / work / fact / deliverable。
 * 不认识漏洞、资产。默认启动路径不得 import 本文件。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type NodeKind = "goal" | "work" | "fact" | "deliverable";

export interface GraphNode {
  id: string;
  taskId: string;
  kind: NodeKind;
  title: string;
  body: string;
  /** 依赖的 fact id。work 在依赖未满足时不得领取。 */
  dependsOn: string[];
  status: "open" | "claimed" | "done";
  createdAt: string;
}

export class WorkGraphStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        depends_on TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL
      );
    `);
  }

  /**
   * 把本 store 的 sqlite 连接交给同库的 EffectQueue。
   *
   * 为什么要一个显式方法而不是让 effects.ts 直接挖私有字段：
   * 访问意图写在名字里 —— 只有"共享同一连接以获得事务一致性"这一个
   * 合法用途。返回类型收窄成 DatabaseSync，调用方拿不到 store 本体。
   */
  queueAccessForTest(): DatabaseSync {
    return this.db;
  }

  openTask(title: string, id = randomId("task")): string {
    this.db.prepare(
      "INSERT INTO tasks (id, title, created_at) VALUES (?, ?, ?)",
    ).run(id, title, now());
    return id;
  }

  getTask(id: string): { id: string; title: string } | null {
    const row = this.db.prepare("SELECT id, title FROM tasks WHERE id = ?").get(id) as
      | { id: string; title: string }
      | undefined;
    return row ?? null;
  }

  addNode(input: {
    taskId: string;
    kind: NodeKind;
    title: string;
    body?: string;
    dependsOn?: string[];
    id?: string;
    status?: GraphNode["status"];
  }): GraphNode {
    const node: GraphNode = {
      id: input.id ?? randomId(input.kind),
      taskId: input.taskId,
      kind: input.kind,
      title: input.title,
      body: input.body ?? "",
      dependsOn: input.dependsOn ?? [],
      status: input.status ?? "open",
      createdAt: now(),
    };
    this.db.prepare(
      `INSERT INTO nodes (id, task_id, kind, title, body, depends_on, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      node.id,
      node.taskId,
      node.kind,
      node.title,
      node.body,
      JSON.stringify(node.dependsOn),
      node.status,
      node.createdAt,
    );
    return node;
  }

  listNodes(taskId: string): GraphNode[] {
    const rows = this.db.prepare(
      "SELECT * FROM nodes WHERE task_id = ? ORDER BY created_at, id",
    ).all(taskId) as Array<Record<string, string>>;
    return rows.map(rowToNode);
  }

  getNode(id: string): GraphNode | null {
    const row = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as
      | Record<string, string>
      | undefined;
    return row ? rowToNode(row) : null;
  }

  setStatus(id: string, status: GraphNode["status"]): void {
    this.db.prepare("UPDATE nodes SET status = ? WHERE id = ?").run(status, id);
  }

  /** 写回后补依赖。fact 只有 done 才算满足。 */
  setDependsOn(id: string, dependsOn: string[]): void {
    this.db.prepare("UPDATE nodes SET depends_on = ? WHERE id = ?").run(
      JSON.stringify(dependsOn),
      id,
    );
  }

  close(): void {
    this.db.close();
  }
}

function rowToNode(row: Record<string, string>): GraphNode {
  return {
    id: row.id,
    taskId: row.task_id,
    kind: row.kind as NodeKind,
    title: row.title,
    body: row.body,
    dependsOn: JSON.parse(row.depends_on) as string[],
    status: row.status as GraphNode["status"],
    createdAt: row.created_at,
  };
}

function now(): string {
  return new Date().toISOString();
}

function randomId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
