import "./env";
import {
  installContentLayout,
  installRuntimeDefaults,
  installWorkbenchIdentity,
  installWorkbenchProduct,
} from "@ontomato/workbench-server";
import { installModelAgentCatalog } from "@ontomato/workbench-server/logging/model-agents";
import { installWorkspaceArtifactText } from "@ontomato/workbench-server/platform/diagnosis/observe/workspace-artifact/artifact-text";
import { ossContentLayout } from "./content";
import { configureOssI18n } from "./i18n";
import { ossIdentity } from "./identity";
import { ossModelAgents } from "./model-agents";
import { ossProduct } from "./product";
import { productRoot } from "./root";
import { ossRuntimeDefaults } from "./runtime-defaults";
import { ossWorkspaceArtifactText } from "./workspace-artifact-text";

installContentLayout(ossContentLayout(productRoot));
installWorkbenchProduct(ossProduct);
installModelAgentCatalog(ossModelAgents);
installRuntimeDefaults(ossRuntimeDefaults);
installWorkbenchIdentity(ossIdentity);
installWorkspaceArtifactText(ossWorkspaceArtifactText);
configureOssI18n();

const { runOfflineAgentsAndSkillsCli } = await import(
  "@ontomato/workbench-server/offline-upgrade/agents-and-skills"
);

await runOfflineAgentsAndSkillsCli(process.argv.slice(2));
