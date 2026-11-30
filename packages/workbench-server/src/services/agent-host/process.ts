import { runtimeRunSnapshotSchema } from "@ontomato/contracts/agent-runtime";
import { RuntimeClient } from "../../infrastructure/agent-runtime/client";
import type { AgentHostOwner } from "./types";

/** The runtime authorizes the delegation relationship before crossing its host boundary. */
export class ChannelProcessClient {
  readonly runtime: RuntimeClient;
  constructor(owner: AgentHostOwner, readonly session: string, readonly task: string) { this.runtime = new RuntimeClient(owner.domainId, undefined, owner.userId); }
  private path() { return `/v1/channel/sessions/${this.session}/tasks/${this.task}/process`; }
  async admit(signal?: AbortSignal): Promise<void> {
    await this.runtime.request(this.path() + "/admission", "GET", undefined, undefined, signal);
  }
  async run(signal?: AbortSignal) {
    return runtimeRunSnapshotSchema.parse(await this.runtime.request(this.path(), "GET", undefined, undefined, signal));
  }
  events(after: { seq: number; streamId: string }, signal: AbortSignal) {
    return this.runtime.channelStream(this.path() + `/events?${new URLSearchParams({ afterSeq: String(after.seq), streamId: after.streamId })}`, signal);
  }
}
