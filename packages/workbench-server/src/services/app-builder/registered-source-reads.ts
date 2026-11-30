import { panelReadParameterSchemas as paramsSchema } from "@ontomato/contracts/panel-projection";
import { APPLICATION } from "@ontomato/contracts/platform-object-types";
import { ownerFactsRegistration, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { ApplicationBuilderReadAdapter, sourceCommitPage } from "./application-panel-reads";
import {
  prepareBuilderProjectFacts, readBuilderSourceCommits, readBuilderSourceDiff, readBuilderSourceFile, readBuilderSourceFiles,
  readBuilderSourceReleases, type AuthorizedProjectContext,
} from "./project-service";

function builderSourceRead(
  method: string,
  live: boolean,
  read: (context: AuthorizedProjectContext, adapter: ApplicationBuilderReadAdapter, params: Record<string, unknown>) => Promise<unknown>,
): RegisteredDataReadRegistration {
  return ownerFactsRegistration(APPLICATION, method, async ({ owner, credentials, selection, params }) => {
    const project = await prepareBuilderProjectFacts(owner, selection.primaryKey!, { live });
    const adapter = new ApplicationBuilderReadAdapter(owner, credentials);
    return {
      facts: project.facts,
      async present(_viewer, results) {
        return read(await project.context(results), adapter, params);
      },
    };
  });
}

export const applicationBuilderSourceDataReadRegistrations: RegisteredDataReadRegistration[] = [
  builderSourceRead("sourceFiles", true, async (context, adapter, params) => {
    const commit = paramsSchema.workspaceCommit.optional().parse(params.commit);
    return adapter.presentSourceFiles(await readBuilderSourceFiles(context, commit));
  }),
  builderSourceRead("sourceFile", true, async (context, adapter, params) => {
    const path = paramsSchema.workspacePath.parse(params.path);
    const commit = paramsSchema.workspaceCommit.optional().parse(params.commit);
    return adapter.presentSourceFile(await readBuilderSourceFile(context, path, commit));
  }),
  builderSourceRead("sourceCommits", false, async (context, adapter, params) => {
    const { offset, limit } = sourceCommitPage(params);
    return adapter.presentSourceCommits(await readBuilderSourceCommits(context, offset, limit), offset);
  }),
  builderSourceRead("sourceDiff", false, async (context, adapter, params) => {
    const target = paramsSchema.workspaceDiffTarget.optional().parse(params.target) ?? "latest";
    return adapter.presentSourceDiff(context.appId, await readBuilderSourceDiff(context, target));
  }),
  ownerFactsRegistration(APPLICATION, "sourceReleases", async ({ owner, credentials, selection }) => {
    const project = await prepareBuilderProjectFacts(owner, selection.primaryKey!, { live: false });
    const adapter = new ApplicationBuilderReadAdapter(owner, credentials);
    return {
      facts: project.facts,
      async present(_viewer, results) {
        const context = await project.context(results);
        return adapter.presentSourceReleases(await readBuilderSourceReleases(owner.domainId, context));
      },
    };
  }),
];
