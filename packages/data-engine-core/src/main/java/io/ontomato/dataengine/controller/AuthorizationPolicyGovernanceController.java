package io.ontomato.dataengine.controller;

import io.ontomato.dataengine.panelreads.OntologyNeighborScope;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess.Owned;

import static io.ontomato.dataengine.service.authorization.AuthorizationService.*;
import static io.ontomato.dataengine.service.authorization.AuthorizationTypes.*;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.applications.ApplicationCatalog;
import io.ontomato.dataengine.bean.workflow.GrantScope;
import io.ontomato.dataengine.bean.workflow.Workflow;
import io.ontomato.dataengine.dao.WorkflowDao;
import io.ontomato.dataengine.schedules.TaskStore;
import io.ontomato.dataengine.service.agent.OntologyAgentStore;
import io.ontomato.dataengine.core.bean.R;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.QueryGrantService;
import io.ontomato.dataengine.service.WorkbenchServiceAuthentication;
import io.ontomato.dataengine.service.authorization.AuthorizationAccessInspector;
import io.ontomato.dataengine.service.authorization.AuthorizationAccessInspector.InspectRequest;
import io.ontomato.dataengine.service.authorization.AuthorizationAccessInspector.InspectResult;
import io.ontomato.dataengine.service.authorization.AuthorizationPolicies;
import io.ontomato.dataengine.service.authorization.ManagementEndpoint;
import io.ontomato.dataengine.service.authorization.PolicyEntryRoots;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import io.ontomato.dataengine.service.authorization.AuthorizationStore;
import jakarta.servlet.http.HttpServletRequest;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.stream.Collectors;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.Map;
import org.springframework.context.annotation.Bean;
import org.springframework.http.HttpStatus;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Owned
@RequestMapping("/authorization/policies")
public class AuthorizationPolicyGovernanceController {
    public record EntryRootsRequest(String policyId, Set<String> entryIds) {}
    public record GrantItem(Kind kind, String id, Verb verb, GrantScope scope) {}
    public record GrantEntriesRequest(String policyId, List<String> entryIds, List<GrantItem> acceptedObjects) {}
    public record GrantEntriesResult(String policyId, int grantedEntryCount, int grantedObjectCount) {}
    public record RevokeEntriesResult(String policyId, int revokedEntryCount, int revokedObjectCount) {}
    public record PolicyRequest(String policyId) {}
    public record PendingItem(long id, String source, String changeKey, String actorId, String entryId,
                              Kind kind, String targetId, Verb verb, GrantScope scope) {}
    public record PendingResult(String policyId, boolean canManage, Set<String> targetPolicyRoleIds,
                                List<PendingItem> items) {}
    public record Resolution(Long id, Boolean confirm, GrantScope scope) {}
    public record ResolvePendingRequest(String policyId, List<Resolution> resolutions) {}
    public record ResolvePendingResult(String policyId, int resolvedCount) {}
    public record PolicyGrantFact(String policyId, Kind targetKind, String targetKey, Verb verb, GrantScope scope) {}
    public record GraphFacts(List<PolicyRef> rolePolicies, String domainPolicyId,
                             List<ApplicationCatalog.VisibleEntry> entries,
                             List<PolicyGrantFact> policyGrants) {}
    public record ProductGraphGrant(String policyId, Kind targetKind, String targetKey, Verb verb) {}
    public record ProductGraphAuthorization(List<PolicyRef> rolePolicies,
                                            List<ApplicationCatalog.VisibleEntry> entries,
                                            List<ProductGraphGrant> policyGrants) {}

    private final WorkbenchServiceAuthentication workbench;
    private final IdentityService identity;
    private final AuthorizationService authorization;
    private final AuthorizationPolicies policies;
    private final AuthorizationAccessInspector inspector;
    private final ApplicationCatalog catalog;
    private final AuthorizationStore store;
    private final PolicyEntryRoots entryRoots;
    private final WorkflowDao workflows;
    private final TaskStore triggers;

    public AuthorizationPolicyGovernanceController(WorkbenchServiceAuthentication workbench, IdentityService identity,
            AuthorizationService authorization, AuthorizationPolicies policies, AuthorizationAccessInspector inspector,
            ApplicationCatalog catalog, AuthorizationStore store, PolicyEntryRoots entryRoots,
            WorkflowDao workflows, TaskStore triggers) {
        this.workbench = workbench;
        this.identity = identity;
        this.authorization = authorization;
        this.policies = policies;
        this.inspector = inspector;
        this.catalog = catalog;
        this.store = store;
        this.entryRoots = entryRoots;
        this.workflows = workflows;
        this.triggers = triggers;
    }

    @PostMapping("/entry-roots")
    public PolicyEntryRoots.EntryRootsResult entryRoots(HttpServletRequest request, @RequestBody EntryRootsRequest input, Locale locale) {
        var ctx = authorization.resolveSubject(actor(request));
        return entryRoots.read(ctx, input.policyId(),
                input.entryIds() == null ? Set.of() : input.entryIds(), locale);
    }

    @PostMapping("/entries:grant")
    public GrantEntriesResult grantEntries(HttpServletRequest request, @RequestBody GrantEntriesRequest input) {
        var ctx = authorization.resolveSubject(actor(request));
        var policyId = requirePolicyId(input.policyId());
        if (input.entryIds() == null || input.acceptedObjects() == null)
            throw badRequest("Entry IDs and accepted objects are required.");

        var domainId = ctx.identity().domainId();
        var entries = input.entryIds().stream().map(id -> {
            if (blank(id)) throw badRequest("Each entry requires an ID.");
            return new ObjectTarget(domainId, Kind.ENTRY, id);
        }).distinct().toList();
        var grants = input.acceptedObjects().stream().map(item -> {
            if (item == null || item.kind() == null || item.kind() == Kind.ENTRY || item.verb() == null || item.id() == null)
                throw badRequest("Each accepted object requires a kind, ID and verb.");
            return new ObjectGrant(policyId, new ObjectTarget(domainId, item.kind(), item.id()), item.verb(), item.scope());
        }).distinct().toList();
        policies.grantEntries(ctx, policyId, entries, grants);
        return new GrantEntriesResult(policyId, entries.size(), grants.size());
    }

    @Transactional
    @PostMapping("/entries:revoke")
    public RevokeEntriesResult revokeEntries(HttpServletRequest request, @RequestBody GrantEntriesRequest input) {
        var ctx = authorization.resolveSubject(actor(request));
        var policyId = requirePolicyId(input.policyId());
        if (input.entryIds() == null || input.acceptedObjects() == null)
            throw badRequest("Entry IDs and removed objects are required.");

        var domainId = ctx.identity().domainId();
        var entries = input.entryIds().stream().map(id -> {
            if (blank(id)) throw badRequest("Each entry requires an ID.");
            return new ObjectTarget(domainId, Kind.ENTRY, id);
        }).distinct().toList();
        var grants = input.acceptedObjects().stream().map(item -> {
            if (item == null || item.kind() == null || item.kind() == Kind.ENTRY || item.verb() == null || item.id() == null)
                throw badRequest("Each removed object requires a kind, ID and verb.");
            return new ObjectGrant(policyId, new ObjectTarget(domainId, item.kind(), item.id()), item.verb(), item.scope());
        }).distinct().toList();
        policies.revokeEntries(ctx, policyId, entries, grants);
        return new RevokeEntriesResult(policyId, entries.size(), grants.size());
    }

    @PostMapping("/pending:list")
    public PendingResult listPending(HttpServletRequest request, @RequestBody PolicyRequest input) {
        var ctx = authorization.resolveSubject(actor(request));
        var policyId = requirePolicyId(input.policyId());
        var items = policies.listPending(ctx, policyId).stream().map(item -> {
            var grant = item.grant();
            return new PendingItem(item.id(), item.source(), item.changeKey(), item.actorId(),
                    item.entry() == null ? null : item.entry().id(), grant.target().kind(), grant.target().id(),
                    grant.verb(), grant.scope());
        }).toList();
        var roles = policies.policyRoleIds(ctx, policyId);
        var canManage = authorization.decide(ctx, new Management(AuthorizationPolicies.CHANGE)).allowed();
        return new PendingResult(policyId, canManage, roles, items);
    }

    @Transactional
    @PostMapping("/pending:resolve")
    public ResolvePendingResult resolvePending(HttpServletRequest request, @RequestBody ResolvePendingRequest input) {
        var ctx = authorization.resolveSubject(actor(request));
        var policyId = requirePolicyId(input.policyId());
        if (input.resolutions() == null || input.resolutions().isEmpty())
            throw badRequest("At least one pending resolution is required.");
        for (var resolution : input.resolutions()) {
            if (resolution == null || resolution.id() == null || resolution.id() <= 0 || resolution.confirm() == null)
                throw badRequest("Each resolution requires a pending ID and a confirm flag.");
        }
        for (var resolution : input.resolutions()) {
            policies.resolvePending(ctx, policyId, resolution.id(), resolution.confirm(), resolution.scope());
        }
        return new ResolvePendingResult(policyId, input.resolutions().size());
    }

    @PostMapping("/access:inspect")
    public InspectResult inspectAccess(HttpServletRequest request, @RequestBody InspectRequest input) {
        return inspector.inspectAccess(authorization.resolveSubject(actor(request)), input);
    }

    public record RegistrationTarget(Kind kind, String key) {}
    public record RegistrationRequest(List<RegistrationTarget> targets) {}

    @ManagementEndpoint(AuthorizationPolicies.READ)
    @PostMapping("/registered-targets/check")
    public R<Set<RegistrationTarget>> registeredTargets(@RequestBody RegistrationRequest input) {
        if (input.targets() == null || input.targets().stream()
                .anyMatch(target -> target == null || target.kind() == null || blank(target.key())))
            throw badRequest("Each target requires a kind and a stable key");
        var keysByKind = input.targets().stream().collect(Collectors.groupingBy(RegistrationTarget::kind,
                Collectors.mapping(RegistrationTarget::key, Collectors.toSet())));
        var domainId = identity.getCurrentUser().getDomainId();
        var matches = new java.util.LinkedHashSet<RegistrationTarget>();
        for (Map.Entry<Kind, Set<String>> group : keysByKind.entrySet()) {
            var keys = group.getValue();
            var registered = switch (group.getKey()) {
                case ENTRY -> catalog.registeredEntryIds(domainId, keys);
                case APPLICATION -> catalog.registeredApplicationIds(domainId, keys);
                case WORKFLOW -> workflows.queryList(null, domainId).stream().map(Workflow::getId)
                        .filter(keys::contains).collect(Collectors.toSet());
                case TRIGGER -> triggers.registeredIds(domainId, keys);
                case AGENT -> keys.contains(OntologyAgentStore.RETRIEVER) ? Set.of(OntologyAgentStore.RETRIEVER) : Set.<String>of();
                default -> throw badRequest("This runtime does not own registrations for " + group.getKey());
            };
            registered.forEach(key -> matches.add(new RegistrationTarget(group.getKey(), key)));
        }
        return R.ok(matches);
    }

    @PostMapping("/graph-facts")
    public GraphFacts graphFacts(HttpServletRequest request) {
        var domainId = actor(request).domainId();
        var policyGrants = store.domainObjectGrants(domainId).stream()
                .map(AuthorizationPolicyGovernanceController::policyGrantFact).toList();
        return new GraphFacts(store.domainRolePolicies(domainId), store.domainPolicy(domainId).policyId(),
                catalog.visibleEntries(identity.getCurrentUser()), policyGrants);
    }

    static PolicyGrantFact policyGrantFact(ObjectGrant grant) {
        return new PolicyGrantFact(grant.policyId(), grant.target().kind(), grant.target().id(), grant.verb(), grant.scope());
    }

    @Bean
    WorkbenchPanelRead ontologyPolicyEntryGrants() {
        // The batch verifies the service and ordinary domain member, as graphFacts does.
        return new WorkbenchPanelRead("platform:OntologyType", "permission-policy.can-enter-application", (subject, parameters) -> {
            var scope = OntologyNeighborScope.parse(parameters, "platform:PermissionPolicy", "platform:Application");
            var domain = subject.identity().domainId();
            var grants = scope.outgoing() ? store.policyEntryGrants(domain, scope.centerId())
                    : store.applicationEntryGrants(domain, scope.centerId());
            return grants.stream().map(AuthorizationPolicyGovernanceController::policyGrantFact).toList();
        });
    }

    @Bean
    WorkbenchPanelRead ontologyPolicyActionGrants() {
        // The batch verifies the service and ordinary domain member, as graphFacts does.
        return new WorkbenchPanelRead("platform:OntologyType", "permission-policy.can-execute-action", (subject, parameters) -> {
            var scope = OntologyNeighborScope.parse(parameters, "platform:PermissionPolicy", "platform:Action");
            var domain = subject.identity().domainId();
            var grants = scope.outgoing() ? store.policyActionGrants(domain, scope.centerId())
                    : store.actionPolicyGrants(domain, scope.centerId());
            return grants.stream().map(AuthorizationPolicyGovernanceController::policyGrantFact).toList();
        });
    }

    record EntryGrantApplicationNames(List<JSONObject> applications, Set<String> shared) {}

    @Bean
    WorkbenchPanelRead ontologyEntryGrantApplicationNames() {
        return new WorkbenchPanelRead("platform:OntologyType", "entryGrantApplicationNames", (subject, parameters) -> {
            var scope = OntologyNeighborScope.parse(parameters, "platform:PermissionPolicy", "platform:Application");
            if (!scope.outgoing()) throw badRequest("Expected a permission policy center");
            var ids = store.policyEntryGrants(subject.identity().domainId(), scope.centerId()).stream()
                .map(grant -> grant.target().id().split("/", 2)[0]).filter(id -> !id.isEmpty()).collect(Collectors.toSet());
            var applications = catalog.ontologyApplicationNames(subject, ids);
            var visibleIds = applications.stream().map(app -> app.getString("id")).collect(Collectors.toSet());
            var shared = visibleIds.isEmpty() ? Set.<String>of()
                    : domainSharedApplications(subject.identity().domainId(), catalog.visibleEntries(subject, visibleIds));
            return new EntryGrantApplicationNames(applications, shared);
        });
    }

    public record PolicyCreateKind(String policyId, Kind targetKind) {}

    @Bean
    WorkbenchPanelRead policyInstanceCreateKinds() {
        // The batch verifies the service and ordinary domain member, as the graph endpoint does.
        return new WorkbenchPanelRead("platform:PermissionPolicy", "instanceCreateKinds", (subject, parameters) -> {
            if (!(parameters.get("targetKinds") instanceof List<?> requested) || requested.isEmpty())
                throw badRequest("Expected CREATE target kinds");
            var kinds = Arrays.stream(Kind.values()).filter(kind -> requested.contains(kind.name())).collect(Collectors.toSet());
            if (kinds.size() != requested.size()) throw badRequest("Invalid CREATE target kinds");
            kinds.forEach(AuthorizationPolicies::requireCreateDecision);
            return store.domainObjectGrants(subject.identity().domainId()).stream()
                .filter(grant -> grant.verb() == Verb.CREATE && kinds.contains(grant.target().kind()))
                .map(grant -> new PolicyCreateKind(grant.policyId(), grant.target().kind())).distinct().toList();
        });
    }

    public ProductGraphAuthorization productGraphAuthorization(SubjectContext subject,
            List<ApplicationCatalog.ProductGraphCandidate> directoryCandidates) {
        // The registered read boundary verifies the service, ordinary viewer and placement.
        var domain = subject.identity().domainId();
        var candidates = directoryCandidates.stream().filter(ApplicationCatalog.ProductGraphCandidate::canMaintain).toList();
        if (candidates.isEmpty()) return new ProductGraphAuthorization(List.of(), List.of(), List.of());
        var appIds = candidates.stream().map(ApplicationCatalog.ProductGraphCandidate::id).collect(Collectors.toSet());
        var entries = candidates.stream().flatMap(candidate -> candidate.maintainableEntries().stream()).toList();
        var entryIds = entries.stream().map(ApplicationCatalog.VisibleEntry::id).collect(Collectors.toSet());
        var entryVerbs = Set.of(Verb.ENTER, Verb.USE, Verb.VIEW, Verb.EDIT);
        var grants = store.domainObjectGrants(domain).stream().filter(grant -> {
            var target = grant.target();
            return (target.kind() == Kind.APPLICATION && grant.verb() == Verb.EDIT && appIds.contains(target.id()))
                || (target.kind() == Kind.ENTRY && entryVerbs.contains(grant.verb())
                    && entryIds.contains(target.id()));
        }).map(grant -> new ProductGraphGrant(grant.policyId(), grant.target().kind(), grant.target().id(), grant.verb())).toList();
        var policyIds = grants.stream().map(ProductGraphGrant::policyId).collect(Collectors.toSet());
        var roles = store.domainRolePolicies(domain).stream()
            .filter(role -> role.kind() == PolicyKind.OBJECT && policyIds.contains(role.policyId())).toList();
        var grantedEntries = grants.stream().filter(grant -> grant.targetKind() == Kind.ENTRY)
            .map(ProductGraphGrant::targetKey).collect(Collectors.toSet());
        return new ProductGraphAuthorization(roles, entries.stream().filter(entry -> grantedEntries.contains(entry.id())).toList(), grants);
    }

    @Bean
    WorkbenchPanelRead ontologyDomainSharedApplications() {
        return new WorkbenchPanelRead("platform:Application", "ontologyDomainShared", (subject, parameters) -> {
            var domain = subject.identity().domainId();
            var entries = parameters.containsKey("ids")
                    ? catalog.visibleEntries(subject, ontologyEndpointIds(parameters.get("ids")))
                    : catalog.visibleEntries(subject);
            return domainSharedApplications(domain, entries);
        });
    }

    private Set<String> domainSharedApplications(String domain, List<ApplicationCatalog.VisibleEntry> entries) {
        var domainPolicy = Set.of(store.domainPolicy(domain).policyId());
        var shared = new LinkedHashSet<String>();
        for (var entry : entries) {
            if (!shared.contains(entry.applicationId()) && !store.objectGrants(
                new ObjectTarget(domain, Kind.ENTRY, entry.id()), Verb.ENTER, domainPolicy).isEmpty()) {
                shared.add(entry.applicationId());
            }
        }
        return shared;
    }

    @Bean
    WorkbenchPanelRead ontologyDomainSharedProducts() {
        return new WorkbenchPanelRead("platform:OntologyType", "domainSharedUse", (subject, parameters) -> {
            var kind = switch (parameters.get("kind")) {
                case String value when value.equals("PANEL") -> Kind.PANEL;
                case String value when value.equals("AGENT") -> Kind.AGENT;
                case null, default -> throw badRequest("Expected PANEL or AGENT");
            };
            var domain = subject.identity().domainId();
            var policy = store.domainPolicy(domain).policyId();
            if (kind == Kind.PANEL && parameters.containsKey("ids")) {
                return ontologyEndpointIds(parameters.get("ids")).stream()
                        .filter(id -> !store.objectGrants(new ObjectTarget(domain, kind, id), Verb.USE, Set.of(policy)).isEmpty())
                        .collect(Collectors.toSet());
            }
            if (kind == Kind.AGENT && parameters.containsKey("ids")) {
                return store.policyUseKeys(domain, policy, kind, ontologyEndpointIds(parameters.get("ids")));
            }
            return store.objectKeysByVerb(domain, kind, Set.of(Verb.USE), Set.of(policy))
                .getOrDefault(Verb.USE, Set.of());
        });
    }

    private static Set<String> ontologyEndpointIds(Object raw) {
        if (!(raw instanceof List<?> ids) || ids.isEmpty()
                || ids.stream().anyMatch(id -> !(id instanceof String key) || key.isBlank()))
            throw badRequest("Expected nonempty ontology endpoint IDs");
        return ids.stream().map(String.class::cast).collect(Collectors.toSet());
    }

    @ExceptionHandler(HttpMessageNotReadableException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public void malformedBody() {}

    private VerifiedIdentity actor(HttpServletRequest request) {
        workbench.authenticate(request);
        if (request.getAttribute(QueryGrantService.ATTRIBUTE) != null)
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED, "Normal user authentication is required.");
        var user = identity.getCurrentUser();
        if (user == null || !user.isEnable() || blank(user.getId()) || blank(user.getDomainId()))
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED, "An active user in a domain is required.");
        return new VerifiedIdentity(user.getDomainId(), identity.workbenchSubjectId(user), CredentialLimit.UNRESTRICTED);
    }

    private static String requirePolicyId(String policyId) {
        if (blank(policyId)) throw badRequest("A policy ID is required.");
        return policyId;
    }

    private static boolean blank(String value) {
        return value == null || value.isBlank();
    }

    private static ResponseStatusException badRequest(String message) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, message);
    }
}
