package io.ontomato.dataengine.service.authorization;

import io.ontomato.dataengine.applications.ApplicationCatalog;
import io.ontomato.dataengine.applications.PolicyEntryCatalog;
import io.ontomato.dataengine.applications.PolicyEntryCatalog.EntryRoot;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.workflow.GrantScope;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.service.authorization.AuthorizationAccessInspector.WorkflowStepAction;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Management;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Kind;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class PolicyEntryRoots {
    public record EntryRootsResult(String policyId, List<EntryRoot> entries, List<ExistingGrant> existingGrants,
                                   Set<String> targetPolicyRoleIds, Map<Verb, String> grantRestrictions,
                                   List<PublishedAction> publishedActions,
                                   List<WorkflowStepAction> workflowStepActions) {}
    public record PublishedAction(String id, String name, String targetClass, String targetKeyField) {}
    public record ExistingGrant(String policyId, Kind kind, String id, Verb verb, GrantScope scope) {}

    private final AuthorizationService authorization;
    private final AuthorizationPolicies policies;
    private final AuthorizationAccessInspector inspector;
    private final ApplicationCatalog catalog;
    private final AuthorizationSubjects subjects;
    private final AuthorizationStore store;
    private final ActionDao actions;

    public PolicyEntryRoots(AuthorizationService authorization, AuthorizationPolicies policies,
            AuthorizationAccessInspector inspector, ApplicationCatalog catalog, AuthorizationSubjects subjects,
            AuthorizationStore store, ActionDao actions) {
        this.authorization = authorization;
        this.policies = policies;
        this.inspector = inspector;
        this.catalog = catalog;
        this.subjects = subjects;
        this.store = store;
        this.actions = actions;
    }

    public EntryRootsResult read(SubjectContext ctx, String policyId, Set<String> entryIds, Locale locale) {
        requireRead(ctx);
        var domainId = ctx.identity().domainId();
        var entries = PolicyEntryCatalog.list(catalog, subjects, domainId, entryIds, locale);
        var targetPolicyId = policyId == null || policyId.isBlank() ? null : policyId;
        var existing = List.<ExistingGrant>of();
        var roles = Set.<String>of();
        if (targetPolicyId != null) {
            existing = policies.listObjectGrants(ctx, targetPolicyId).stream()
                    .map(grant -> new ExistingGrant(grant.policyId(), grant.target().kind(),
                            grant.target().id(), grant.verb(), grant.scope()))
                    .toList();
            roles = policies.policyRoleIds(ctx, targetPolicyId);
        }
        var restrictions = targetPolicyId == null ? Map.<Verb, String>of() : store.objectGrantRestrictions(domainId, targetPolicyId);
        return new EntryRootsResult(targetPolicyId, entries, existing, roles, restrictions,
                publishedActions(domainId), inspector.workflowStepActions(domainId));
    }

    private List<PublishedAction> publishedActions(String domainId) {
        return actions.queryList(null, null, null, domainId).stream()
                .map(row -> (Action) row[0])
                .filter(action -> Action.STATUS_PUBLISHED.equals(action.getStatus()))
                .map(action -> {
                    var target = action.getTarget();
                    return new PublishedAction(action.getId(), action.getName(), target == null ? null : target.className(),
                            target == null ? null : target.keyParameter());
                }).toList();
    }

    private void requireRead(SubjectContext ctx) {
        var decision = authorization.decide(ctx, new Management(AuthorizationPolicies.READ));
        if (!decision.allowed()) throw new ResponseStatusException(HttpStatus.FORBIDDEN, decision.reason());
    }

}
