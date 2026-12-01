import type { ShellContext } from "./context";
import type { ConversationDisplay } from "./conversation-display";
import { inject, type Component, type InjectionKey } from "vue";
import type { DefaultAgent } from "@ontomato/contracts/default-agent";
import type { ArtifactActionsSlotScope, ArtifactRendererOverride, ConversationArtifacts, ShellFeedbackPort, ShellPanelOperationsPort } from "./types";

/** Authenticated artifact access and page services for mounted conversation components. */
export interface PanelChatHost {
  artifacts: ConversationArtifacts;
  /** Available on authenticated hosts that support message feedback. */
  feedback?: ShellFeedbackPort;
  panelOperations?: ShellPanelOperationsPort;
  /** The native host's links to pages outside the paired conversation display. */
  pageLinks?: ShellContext["pageLink"];
  /** Native artifact renderers used when a member supplies no override of its own. */
  artifactRenderers?: readonly ArtifactRendererOverride[];
  /** Business actions the host shows with every artifact when the conversation member does not fill its own slot. */
  artifactActions?: Component<ArtifactActionsSlotScope>;
  display?: () => ConversationDisplay | null;
  shown?: () => boolean;
  /** Optional application entry default agent used when a projection declares `agent: "page-default"`. */
  defaultAgent?: DefaultAgent;
  /**
   * Claim the page's composer surface while an embedded `AgentChat` is mounted so the host hides its bottom
   * `PageComposer` and never shows two places to ask on the same page. Returns a release function called on unmount.
   */
  claimComposer?: () => () => void;
}

export const panelChatHostKey: InjectionKey<PanelChatHost> = Symbol("panel-chat-host");

/** The platform chat host provided to a panel instance, or null outside a platform panel host. */
export function usePanelChatHost(): PanelChatHost | null {
  return inject(panelChatHostKey, null);
}
