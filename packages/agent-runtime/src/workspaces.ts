import { randomUUID } from "node:crypto";
import { mkdir, chmod, rm } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import type { WorkspaceFile } from "@ontomato/contracts/workspaces";
import { RuntimeStore, digest, type Scope } from "./store";
import { allocateUid, type WorkerPolicy } from "./worker";
import { RuntimeError, missing } from "./errors";
import { WorkspaceGit } from "./workspace-git";
export function workspaceDirectory(root: string, scope: Scope, id: string) {
  return path.join(root, "workspaces", digest([scope, id]));
}
export class Workspaces {
  constructor(private store: RuntimeStore, private root: string, private policy: WorkerPolicy) {}
  git(scope: Scope, id: string) { return new WorkspaceGit(workspaceDirectory(this.root, scope, id)); }
  async row(scope: Scope, owner: string, id: string, c: pg.Pool | pg.PoolClient = this.store.pool, lock = false) {
    const row = (await c.query(`SELECT * FROM ${this.store.table("workspaces")} WHERE host_id=$1 AND domain_id=$2 AND id=$3 AND owner_id=$4${lock ? " FOR UPDATE NOWAIT" : ""}`, [scope.hostId, scope.domainId, id, owner])).rows[0];
    if (!row) missing();
    return row;
  }
  async view(scope: Scope, row: Record<string, any>) {
    return { id: row.id, name: row.name, activeRunId: row.active_run_id,
      headCommit: await this.git(scope, row.id).head(), createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() };
  }
  async get(scope: Scope, owner: string, id: string) { return this.view(scope, await this.row(scope, owner, id)); }
  async states(scope: Scope, workspaces: ReadonlyArray<{ id: string; owner: string }>) {
    const { rows } = await this.store.pool.query<{ id: string; active_run_id: string | null; updated_at: Date }>(`
      SELECT w.id, w.active_run_id, w.updated_at
      FROM unnest($3::uuid[], $4::text[]) AS requested(id, owner)
      JOIN ${this.store.table("workspaces")} w ON w.id=requested.id AND w.owner_id=requested.owner
      WHERE w.host_id=$1 AND w.domain_id=$2`,
    [scope.hostId, scope.domainId, workspaces.map(workspace => workspace.id), workspaces.map(workspace => workspace.owner)]);
    if (rows.length !== workspaces.length) missing();
    return rows.map(row => ({ id: row.id, activeRunId: row.active_run_id, updatedAt: row.updated_at.toISOString() }));
  }
  async list(scope: Scope, owner: string, offset: number, limit: number) {
    const rows = (await this.store.pool.query(`SELECT * FROM ${this.store.table("workspaces")} WHERE host_id=$1 AND domain_id=$2 AND owner_id=$3 ORDER BY updated_at DESC,id LIMIT $4 OFFSET $5`, [scope.hostId, scope.domainId, owner, limit, offset])).rows;
    return { items: await Promise.all(rows.map(row => this.view(scope, row))) };
  }
  async create(scope: Scope, owner: string, name: string) {
    const id = randomUUID();
    await mkdir(path.join(this.root, "workspaces"), { recursive: true, mode: 0o711 });
    await chmod(path.join(this.root, "workspaces"), 0o711);
    const uid = this.policy.development ? 0 : await allocateUid(this.policy.uidStatePath!);
    const git = this.git(scope, id);
    await git.initialize();
    if (!this.policy.development) await git.own(uid);
    await this.store.pool.query(`INSERT INTO ${this.store.table("workspaces")} (host_id,domain_id,id,owner_id,name,worker_uid) VALUES($1,$2,$3,$4,$5,$6)`, [scope.hostId, scope.domainId, id, owner, name, uid]);
    return this.get(scope, owner, id);
  }
  async rename(scope: Scope, owner: string, id: string, name: string) {
    await this.row(scope, owner, id);
    await this.store.pool.query(`UPDATE ${this.store.table("workspaces")} SET name=$4,updated_at=now() WHERE host_id=$1 AND domain_id=$2 AND id=$3`, [scope.hostId, scope.domainId, id, name]);
    return this.get(scope, owner, id);
  }
  async write<T>(scope: Scope, owner: string, id: string, fn: (git: WorkspaceGit, uid: number) => Promise<T>) {
    return this.store.transaction(async c => {
      const row = await this.row(scope, owner, id, c, true);
      if (row.active_run_id) throw new RuntimeError(409, "WORKSPACE_BUSY", "Workspace has an active run");
      const result = await fn(this.git(scope, id), Number(row.worker_uid));
      await c.query(`UPDATE ${this.store.table("workspaces")} SET updated_at=now() WHERE host_id=$1 AND domain_id=$2 AND id=$3`, [scope.hostId, scope.domainId, id]);
      return result;
    });
  }
  async replace(scope: Scope, owner: string, id: string, files: WorkspaceFile[], message: string, baseline?: WorkspaceFile[]) {
    return this.write(scope, owner, id, async (git, uid) => {
      const worker = this.policy.development ? undefined : uid;
      if (baseline !== undefined) return git.importMerge(files, baseline, message, worker);
      await git.replace(files, worker);
      return { commit: await git.commit(message) };
    });
  }
  async restore(scope: Scope, owner: string, id: string, commit: string) {
    return this.write(scope, owner, id, async (git, uid) => {
      await git.replace((await git.export(commit)).files, this.policy.development ? undefined : uid);
      return { commit: await git.commit(`Restore ${commit}`) };
    });
  }
  async delete(scope: Scope, owner: string, id: string, deleteSession: (id: string) => Promise<void>) {
    return this.store.transaction(async c => {
      const row = await this.row(scope, owner, id, c, true);
      if (row.active_run_id) throw new RuntimeError(409, "WORKSPACE_BUSY", "Workspace has an active run");
      const sessions = (await c.query(`SELECT id FROM ${this.store.table("sessions")} WHERE host_id=$1 AND domain_id=$2 AND workspace_id=$3`, [scope.hostId, scope.domainId, id])).rows;
      for (const session of sessions) await deleteSession(session.id);
      await c.query(`DELETE FROM ${this.store.table("workspaces")} WHERE host_id=$1 AND domain_id=$2 AND id=$3`, [scope.hostId, scope.domainId, id]);
      await rm(this.git(scope, id).directory, { recursive: true });
      return { sessionIds: sessions.map(s => s.id as string) };
    });
  }
  async saveSession(scope: Scope, sessionId: string, runId: string) {
    const session = await this.store.session(scope, sessionId);
    if (!session.workspaceId) return null;
    const input = (await this.store.messages(scope, sessionId, this.store.pool, runId))
      .find(record => record.message.role === "user")!.message;
    const text = typeof input.content === "string" ? input.content
      : input.content.filter(part => part.type === "text").map(part => part.text).join("\n");
    const message = text.split(/\r?\n/, 1)[0].trim().slice(0, 200);
    const git = this.git(scope, session.workspaceId);
    const before = await git.head();
    const after = await git.commit(message);
    return after === before ? null : after;
  }
  async recover() {
    const rows = (await this.store.pool.query(`SELECT * FROM ${this.store.table("workspaces")} WHERE active_run_id IS NOT NULL`)).rows;
    for (const row of rows) {
      const scope = { hostId: row.host_id, domainId: row.domain_id };
      const { run } = await this.store.run(scope, row.active_run_id);
      const commit = await this.saveSession(scope, run.sessionId, run.id);
      await this.store.pool.query(`UPDATE ${this.store.table("runs")} SET run=jsonb_set(run,'{workspaceCommit}',$4::jsonb) WHERE host_id=$1 AND domain_id=$2 AND id=$3`,
        [scope.hostId, scope.domainId, run.id, JSON.stringify(commit)]);
    }
  }
}
