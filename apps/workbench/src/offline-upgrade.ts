import "./env";
import { installContentLayout, installWorkbenchProduct } from "@ontomato/workbench-server";
import { runOfflineAgentsAndSkillsCli } from "@ontomato/workbench-server/offline-upgrade/agents-and-skills";
import { ossContentLayout } from "./content";
import { ossProduct } from "./product";
import { productRoot } from "./root";

installContentLayout(ossContentLayout(productRoot));
installWorkbenchProduct(ossProduct);

await runOfflineAgentsAndSkillsCli(process.argv.slice(2));
