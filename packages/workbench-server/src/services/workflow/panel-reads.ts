import { WORKFLOW } from "@ontomato/contracts/platform-object-types";
import { defaultReadRegistration, type ContextualReadyPayloadOptions } from "../product-panels/registered-data-read";
import { workflowText } from "./definition";

const workflowReadyOptions: ContextualReadyPayloadOptions = ({ credentials }) => ({
  errorMessage: result => result.code === "WORKFLOW_NOT_FOUND" ? workflowText(credentials.locale)("notFound") : undefined,
});

export const workflowDataReadRegistrations = [
  "count", "list", "query", "record", "graph", "form", "createForm",
  "grantCaseScopedSteps", "grantInForce", "grantSuperseded", "grantDirect",
].map(method => defaultReadRegistration(WORKFLOW, method, workflowReadyOptions));
