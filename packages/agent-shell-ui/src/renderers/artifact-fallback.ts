import type { ArtifactRendererProps } from "../types";

/** Fallback props keep the renderer's original presentation, so inline use retains FileRenderer's own download. */
export function artifactFallbackProps(props: ArtifactRendererProps): ArtifactRendererProps {
  return {
    artifact: props.artifact,
    title: props.title,
    presentation: props.presentation,
    read: props.read,
    openDetails: props.openDetails,
    continueConversation: props.continueConversation,
    fallback: props.fallback,
  };
}
