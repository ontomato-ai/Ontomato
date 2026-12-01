package io.ontomato.dataengine.service.authorization;

import static io.ontomato.dataengine.service.authorization.AuthorizationTypes.*;

import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.action.ActionTarget;
import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.bean.workflow.GrantScope;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.MetricViewDao;
import io.ontomato.dataengine.dao.WorkflowDao;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Management;
import io.ontomato.dataengine.service.authorization.AuthorizationService.ObjectAccess;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.Supplier;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class AuthorizationPolicies implements DefinitionFirstPublication {
    public static final String READ = "authorization.policies.read";
    public static final String CHANGE = "authorization.policies.change";
    private static final Set<Kind> FIRST_PUBLICATION_KINDS = Set.of(Kind.PANEL, Kind.PROJECTION, Kind.COMPONENT,
            Kind.METRIC, Kind.READ_FUNCTION, Kind.AGENT);

    public enum PublicationStatus { granted, pending }
    public record AgentAccess(boolean shared, List<AgentPolicyGrant> grants) {}

    private final AuthorizationStore store;
    private final ManagementOperations operations;
    private final AuthorizationService authorization;
    private final ActionDao actions;
    private final AdminService admin;
    private final FunctionDao functions;
    private final MetricViewDao metrics;
    private final WorkflowDao workflows;

    public AuthorizationPolicies(AuthorizationStore store,
            ManagementOperations operations, AuthorizationService authorization,
            ActionDao actions, AdminService admin, FunctionDao functions, MetricViewDao metrics, WorkflowDao workflows) {
        this.store = store;
        this.operations = operations;
        this.authorization = authorization;
        this.actions = actions;
        this.admin = admin;
        this.functions = functions;
        this.metrics = metrics;
        this.workflows = workflows;
    }

    @org.springframework.stereotype.Component
    static final class Operations implements ManagementOperations.Contributor {
        @Override
        public List<ManagementOperations.Operation> managementOperations() {
            return List.of(new ManagementOperations.Operation(READ, "Read authorization policies", ManagementOperations.Access.READ),
                    new ManagementOperations.Operation(CHANGE, "Change authorization policies", ManagementOperations.Access.CHANGE));
        }
    }

    public void grantObject(SubjectContext ctx, ObjectGrant grant) {
        requireManagement(ctx, CHANGE);
        if (!ctx.identity().domainId().equals(grant.target().domainId()))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "The policy and object must be in your domain.");
        requireObjectGrantShape(grant);
        requireActionScope(grant);
        store.grantObject(grant);
    }

    public void revokeObject(SubjectContext ctx, ObjectGrant grant) {
        requireManagement(ctx, CHANGE);
        if (!ctx.identity().domainId().equals(grant.target().domainId()))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "The policy and object must be in your domain.");
        store.revokeObject(grant);
    }

    @Override
    public boolean requiresSelection() {
        return store.requiresFirstPublicationAudience();
    }

    @Override
    public void grantUse(SubjectContext subject, ObjectTarget target, Selection selection) {
        requireSelection(selection);
        if (selection != null) applyFirstPublication(subject, target, selection.policyId());
    }

    private PublicationStatus applyFirstPublication(SubjectContext ctx, ObjectTarget target, String policyId) {
        if (!FIRST_PUBLICATION_KINDS.contains(target.kind()))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "This object kind has no initial use grant.");
        if (!ctx.identity().domainId().equals(target.domainId()))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "The policy and object must be in your domain.");
        var grant = new ObjectGrant(policyId == null ? store.domainPolicy(target.domainId()).policyId() : policyId,
                target, Verb.USE, null);
        if (policyId != null && !authorization.decide(ctx, new Management(CHANGE)).allowed()) {
            store.addPendingGrant(new PendingGrant(0, "first-publication", target.id(), ctx.identity().userId(), null, grant));
            return PublicationStatus.pending;
        }
        store.grantObject(grant);
        return PublicationStatus.granted;
    }

    public record ObjectAccessPolicies(boolean shared, List<ObjectGrantView> grants) {}

    public ObjectAccessPolicies productAccess(SubjectContext ctx, ObjectTarget target, OwnerFacts facts) {
        requireProductEdit(ctx, target, facts);
        var domain = store.domainPolicy(target.domainId()).policyId();
        var granted = productDomainUseGranted(target, domain);
        var others = store.objectGrantViews(target).stream().filter(grant -> !domain.equals(grant.policyId())).toList();
        return new ObjectAccessPolicies(granted, others);
    }

    public record GrantRowLevel(Map<String, String> fields, Map<String, String> tones) {}

    public record GrantRowPresentation(String className, Function<ObjectGrantView, String> policyKey,
            Function<ObjectGrantView, String> policyLabel, Map<Verb, GrantRowLevel> levels,
            Map<String, String> fieldLabels, String domainLabel, Map<String, String> domainFields) {}

    public static List<Map<String, Object>> grantRows(boolean shared, List<ObjectGrantView> grants,
            GrantRowPresentation presentation) {
        var rows = new ArrayList<Map<String, Object>>();
        for (var grant : grants) {
            var level = presentation.levels().get(grant.verb());
            var fields = new LinkedHashMap<String, Object>(level.fields());
            fields.put("policyId", grant.policyId());
            fields.put("revocable", true);
            rows.add(Map.of("primaryKey", presentation.policyKey().apply(grant), "className", presentation.className(),
                    "label", presentation.policyLabel().apply(grant), "fields", fields,
                    "fieldLabels", presentation.fieldLabels(), "tones", level.tones()));
        }
        if (shared) {
            var fields = new LinkedHashMap<String, Object>(presentation.domainFields());
            fields.put("revocable", false);
            rows.add(Map.of("primaryKey", "domain", "className", presentation.className(),
                    "label", presentation.domainLabel(), "fields", fields));
        }
        return rows;
    }

    public static List<Map<String, Object>> agentGrantRows(AgentAccess access, Function<String, String> label) {
        var use = label.apply("application.grantUse");
        var verb = label.apply("application.grantVerb");
        var grants = access.grants().stream()
                .map(grant -> new ObjectGrantView(grant.policyId(), grant.name(), grant.level())).toList();
        return grantRows(access.shared(), grants, new GrantRowPresentation("platform:AgentDefinition",
                ObjectGrantView::policyId, ObjectGrantView::name,
                Map.of(Verb.VIEW, agentGrantRowLevel(Verb.VIEW, label.apply("grantView"), "info"),
                        Verb.USE, agentGrantRowLevel(Verb.USE, use, "default"),
                        Verb.EDIT, agentGrantRowLevel(Verb.EDIT, label.apply("application.grantEdit"), "warning")),
                Map.of("levelLabel", verb, "verbLabel", verb),
                label.apply("application.grantDomain"), Map.of("level", "use", "levelLabel", use)));
    }

    private static GrantRowLevel agentGrantRowLevel(Verb verb, String label, String tone) {
        var key = verb.name().toLowerCase(Locale.ROOT);
        return new GrantRowLevel(Map.of("level", key, "levelLabel", label, "verb", key, "verbLabel", label),
                Map.of("levelLabel", tone));
    }

    public static List<Map<String, Object>> productGrantRows(ObjectAccessPolicies access, String className,
            Function<String, String> label) {
        var use = productGrantRowLevel(Verb.USE, label.apply("grantUse"), "default");
        var edit = productGrantRowLevel(Verb.EDIT, label.apply("grantEdit"), "warning");
        return grantRows(access.shared(), access.grants(), new GrantRowPresentation(className,
                grant -> grant.policyId() + ":" + grant.verb(),
                grant -> grant.name().isEmpty() ? grant.policyId() : grant.name(),
                Map.of(Verb.USE, use, Verb.EDIT, edit), Map.of("verbLabel", label.apply("grantVerb")),
                label.apply("grantDomain"), use.fields()));
    }

    private static GrantRowLevel productGrantRowLevel(Verb verb, String label, String tone) {
        return new GrantRowLevel(Map.of("verb", verb.name(), "verbLabel", label), Map.of("verbLabel", tone));
    }

    public record ProductRecordAccess(boolean editable, Boolean shared) {}

    public ProductRecordAccess productRecordAccess(SubjectContext ctx, ObjectTarget target, OwnerFacts facts, boolean details) {
        requireProductKind(target);
        requireObjectDecision(target.kind(), target.id(), Verb.USE);
        requireObjectDecision(target.kind(), target.id(), Verb.EDIT);
        var readVerb = target.kind() == Kind.PANEL ? Verb.VIEW : Verb.USE;
        var read = authorization.decide(ctx, new ObjectAccess(target, readVerb, facts));
        if (!read.allowed()) throw new ResponseStatusException(HttpStatus.FORBIDDEN, read.reason());
        var edit = authorization.decide(ctx, new ObjectAccess(target, Verb.EDIT, facts));
        return new ProductRecordAccess(edit.allowed(), details && edit.allowed()
                ? productDomainUseGranted(target, store.domainPolicy(target.domainId()).policyId()) : null);
    }

    private boolean productDomainUseGranted(ObjectTarget target, String policyId) {
        return !store.objectGrants(target, Verb.USE, Set.of(policyId)).isEmpty();
    }

    public void changeProductAccess(SubjectContext ctx, ObjectTarget target, OwnerFacts facts,
            String policyId, Verb verb, boolean remove) {
        requireProductEdit(ctx, target, facts);
        if (verb != Verb.USE && verb != Verb.EDIT)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid product object access verb.");
        if (verb == Verb.EDIT && store.domainPolicy(target.domainId()).policyId().equals(policyId))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "The domain policy only grants product use.");
        var grant = new ObjectGrant(policyId, target, verb, null);
        if (remove) revokeObject(ctx, grant);
        else grantObject(ctx, grant);
    }

    public void setProductDomainUse(SubjectContext ctx, ObjectTarget target, OwnerFacts facts, boolean shared) {
        requireProductEdit(ctx, target, facts);
        var grant = new ObjectGrant(store.domainPolicy(target.domainId()).policyId(), target, Verb.USE, null);
        if (shared) grantObject(ctx, grant);
        else revokeObject(ctx, grant);
    }

    private static void requireProductKind(ObjectTarget target) {
        if (target.kind() != Kind.PANEL && target.kind() != Kind.PROJECTION && target.kind() != Kind.COMPONENT)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Expected a registered product definition.");
    }

    private void requireProductEdit(SubjectContext ctx, ObjectTarget target, OwnerFacts facts) {
        requireProductKind(target);
        requireEdit(ctx, target, facts);
    }

    /** The definition owner calls this with the pre-publication facts on the first transition. */
    public PublicationStatus firstPublication(SubjectContext ctx, ObjectTarget target, OwnerFacts facts, String policyId) {
        if (facts.state() != DefinitionState.DRAFT)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "First publication requires a draft object.");
        requireEdit(ctx, target, facts);
        return applyFirstPublication(ctx, target, policyId);
    }

    public AgentAccess agentAccess(SubjectContext ctx, ObjectTarget target, OwnerFacts facts) {
        requireAgent(target);
        requireEdit(ctx, target, facts);
        var domainPolicyId = store.domainPolicy(target.domainId()).policyId();
        boolean shared = !store.objectGrants(target, Verb.USE, Set.of(domainPolicyId)).isEmpty();
        var grants = store.agentPolicyGrants(target).stream().filter(grant -> !domainPolicyId.equals(grant.policyId())).toList();
        return new AgentAccess(shared, grants);
    }

    public void replaceAgentLevel(SubjectContext ctx, String policyId, ObjectTarget target, Verb level, OwnerFacts facts) {
        requireAgent(target);
        requireManagement(ctx, CHANGE);
        requireEdit(ctx, target, facts);
        if (level != null) requireGrant(Kind.AGENT, target.id(), level, null, false);
        store.replaceAgentLevel(policyId, target, level);
    }

    public void setAgentDomainUse(SubjectContext ctx, ObjectTarget target, OwnerFacts facts, boolean shared) {
        requireAgent(target);
        requireManagement(ctx, CHANGE);
        requireEdit(ctx, target, facts);
        var grant = domainUse(target);
        if (shared) store.grantObject(grant);
        else store.revokeObject(grant);
    }

    private ObjectGrant domainUse(ObjectTarget target) {
        return new ObjectGrant(store.domainPolicy(target.domainId()).policyId(), target, Verb.USE, null);
    }

    private void requireEdit(SubjectContext ctx, ObjectTarget target, OwnerFacts facts) {
        requireGrant(target.kind(), target.id(), Verb.EDIT, null, false);
        var decision = authorization.decide(ctx, new ObjectAccess(target, Verb.EDIT, facts));
        if (!decision.allowed()) throw new ResponseStatusException(HttpStatus.FORBIDDEN, decision.reason());
    }

    private static void requireAgent(ObjectTarget target) {
        if (target.kind() != Kind.AGENT)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "An agent target is required.");
    }

    public static void requireObjectDecision(Kind kind, String id, Verb verb) {
        requireObjectReadVerb(kind, verb);
        if (id == null || id.isBlank())
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid object permission");
    }

    public static void requireObjectReadVerb(Kind kind, Verb verb) {
        if ((verb != Verb.USE && verb != Verb.VIEW && verb != Verb.EDIT) || (!validVerb(kind, verb) && !AuthorizationService.isDerivedReadVerb(kind, verb)))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid object access verb.");
    }

    public static void requireCreateDecision(Kind kind) {
        requireGrant(kind, "", Verb.CREATE, null, false);
    }

    public void retireObject(SubjectContext ctx, ObjectTarget target, OwnerFacts facts) {
        if (target.kind() == Kind.ENTRY || target.kind() == Kind.APPLICATION)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "The definition owner must retire an object.");
        requireEdit(ctx, target, facts);
        store.retireObject(target);
    }

    public void grantManagement(SubjectContext ctx, String policyId, String operationId) {
        requireManagement(ctx, CHANGE);
        operations.require(operationId);
        store.grantManagement(ctx.identity().domainId(), policyId, operationId);
    }

    public void revokeManagement(SubjectContext ctx, String policyId, String operationId) {
        requireManagement(ctx, CHANGE);
        store.revokeManagement(ctx.identity().domainId(), policyId, operationId);
    }

    public record SubjectPolicyGrants(List<ManagementOperations.Operation> managementOperations,
                                      List<ObjectGrant> objectGrants) {}

    public SubjectPolicyGrants subjectPolicyGrants(String domainId, String userId) {
        var context = authorization.resolveSubject(new AuthorizationService.VerifiedIdentity(
                domainId, userId, AuthorizationService.CredentialLimit.UNRESTRICTED));
        var granted = context.roles().administrator() ? operations.list()
                : store.managementOperations(domainId, context.managementPolicyIds()).stream()
                        .sorted().map(operations::require).toList();
        var objects = context.objectPolicyIds().stream().sorted()
                .flatMap(policy -> store.policyObjectGrants(domainId, policy).stream()).toList();
        return new SubjectPolicyGrants(granted, objects);
    }

    /**
     * The grants {@link #subjectPolicyGrants} reports, kept per policy and with the roles that carry each policy, so a
     * page can say which role's policy a right comes from. An administrator's management operations come from the role
     * and not from a policy: {@code administrator} reports that, and the caller adds the whole catalog.
     */
    public SubjectAttribution subjectAttribution(String domainId, String userId) {
        var context = authorization.resolveSubject(new AuthorizationService.VerifiedIdentity(
                domainId, userId, AuthorizationService.CredentialLimit.UNRESTRICTED));
        var roleIdsByPolicy = new LinkedHashMap<String, List<String>>();
        context.policyRefsByRole().forEach((roleId, refs) -> refs.forEach(ref ->
                roleIdsByPolicy.computeIfAbsent(ref.policyId(), key -> new ArrayList<>()).add(roleId)));
        var policies = new ArrayList<PolicyAttribution>();
        for (var policyId : context.managementPolicyIds().stream().sorted().toList()) {
            policies.add(new PolicyAttribution(policyId, List.copyOf(roleIdsByPolicy.get(policyId)),
                    store.managementOperations(domainId, Set.of(policyId)), List.of()));
        }
        for (var policyId : context.objectPolicyIds().stream().sorted().toList()) {
            policies.add(new PolicyAttribution(policyId, List.copyOf(roleIdsByPolicy.get(policyId)), Set.of(),
                    store.policyObjectGrants(domainId, policyId)));
        }
        return new SubjectAttribution(context.roles().administrator(), policies);
    }

    public List<ManagementOperations.Operation> managementCatalog() {
        return operations.list();
    }

    public Set<String> listManagementOperations(SubjectContext ctx, String policyId) {
        requireManagement(ctx, READ);
        return store.managementOperations(ctx.identity().domainId(), Set.of(policyId));
    }

    @Transactional
    public void replaceManagementOperations(SubjectContext ctx, String policyId, Set<String> operationIds) {
        requireManagement(ctx, CHANGE);
        operationIds.forEach(operations::require);
        applyManagementOperations(ctx.identity().domainId(), policyId, operationIds);
    }

    /** Restores the complete operation set for a saved management policy in the caller's transaction. */
    public void restoreManagementOperations(String domainId, String policyId, List<String> operationIds) {
        store.requireManagementPolicy(domainId, policyId);
        var desired = new LinkedHashSet<String>();
        for (String operationId : operationIds) {
            operations.require(operationId);
            if (!desired.add(operationId))
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST,
                        "Duplicate operation_id " + operationId + " for policy_id " + policyId);
        }
        applyManagementOperations(domainId, policyId, desired);
    }

    public void validateRestoredManagementOperation(String operationId, Integer policyType) {
        if (!Objects.equals(policyType, PolicyTypes.MANAGEMENT))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Management operations require a management policy.");
        operations.require(operationId);
    }

    private void applyManagementOperations(String domainId, String policyId, Set<String> desired) {
        var current = store.managementOperations(domainId, Set.of(policyId));
        for (var operationId : current) {
            if (!desired.contains(operationId)) store.revokeManagement(domainId, policyId, operationId);
        }
        for (var operationId : desired) {
            if (!current.contains(operationId)) store.grantManagement(domainId, policyId, operationId);
        }
    }

    public List<ObjectGrant> listObjectGrants(SubjectContext ctx, String policyId) {
        requireManagement(ctx, READ);
        return store.policyObjectGrants(ctx.identity().domainId(), policyId);
    }

    @Transactional
    public void replaceObjectGrants(SubjectContext ctx, String policyId, List<ObjectGrant> desiredGrants) {
        requireManagement(ctx, CHANGE);
        var domainId = ctx.identity().domainId();
        var desired = new LinkedHashSet<ObjectGrant>();
        for (var grant : desiredGrants) {
            if (!domainId.equals(grant.target().domainId()) || !policyId.equals(grant.policyId()))
                throw new ResponseStatusException(HttpStatus.FORBIDDEN, "The policy and object must be in your domain.");
            requireObjectGrantShape(grant);
            requireActionScope(grant);
            desired.add(grant);
        }
        applyObjectGrants(domainId, policyId, desired, store::revokeObject);
    }

    /** Validate the package policy and grant shape before looking up the target. */
    public void validateRestoredObjectGrant(ObjectGrant grant, Integer policyType) {
        requireObjectGrantShape(grant);
        if (!Objects.equals(policyType, PolicyTypes.OBJECT))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Policy " + grant.policyId()
                    + " requires policy type " + PolicyTypes.OBJECT);
    }

    public void validateRestoredObjectPolicy(ObjectGrant grant) {
        store.validateObjectPolicyGrant(grant);
    }

    public void validateRestoredObjectTarget(ObjectGrant grant) {
        requireActionScope(grant);
    }

    /**
     * Restores a policy's complete accepted grant set in the caller's transaction.
     * The caller validates each input with validateRestoredObjectGrant and validates each accepted target before applying it.
     */
    public void restoreObjectGrants(String domainId, String policyId, List<ObjectGrant> grants) {
        store.requireObjectPolicy(domainId, policyId);
        var desired = new LinkedHashSet<ObjectGrant>();
        for (ObjectGrant grant : grants) {
            if (!domainId.equals(grant.target().domainId()) || !policyId.equals(grant.policyId()))
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid domain_id or policy_id in " + grant);
            if (!desired.add(grant))
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Duplicate object grant: " + grant);
        }
        applyObjectGrants(domainId, policyId, desired, store::removeObjectGrantForRestore);
    }

    private void applyObjectGrants(String domainId, String policyId, Set<ObjectGrant> desired, Consumer<ObjectGrant> remove) {
        var current = new LinkedHashSet<>(store.policyObjectGrants(domainId, policyId));
        for (var existing : current) {
            if (!desired.contains(existing)) remove.accept(existing);
        }
        for (var grant : desired) {
            if (!current.contains(grant)) store.grantObject(grant);
        }
    }

    @Transactional
    public void grantEntries(SubjectContext ctx, String policyId, List<ObjectTarget> entries,
            List<ObjectGrant> acceptedObjects) {
        requireManagement(ctx, CHANGE);
        var domainId = ctx.identity().domainId();
        grantEntries(domainId, policyId, entries, acceptedObjects);
    }

    private void grantEntries(String domainId, String policyId, List<ObjectTarget> entries,
            List<ObjectGrant> acceptedObjects) {
        var toGrant = new LinkedHashSet<ObjectGrant>();
        for (var entry : entries) {
            if (!domainId.equals(entry.domainId()) || entry.kind() != Kind.ENTRY)
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Each granted entry must belong to the policy domain.");
            var grant = new ObjectGrant(policyId, entry, Verb.ENTER, null);
            requireGrant(Kind.ENTRY, entry.id(), Verb.ENTER, null, false);
            toGrant.add(grant);
        }
        for (var objectGrant : acceptedObjects) {
            if (!domainId.equals(objectGrant.target().domainId()) || !policyId.equals(objectGrant.policyId()))
                throw new ResponseStatusException(HttpStatus.FORBIDDEN, "The policy and object must be in your domain.");
            requireGrant(objectGrant.target().kind(), objectGrant.target().id(), objectGrant.verb(), objectGrant.scope(), false);
            requireActionScope(objectGrant);
            toGrant.add(objectGrant);
        }
        for (var grant : toGrant) {
            store.grantObject(grant);
        }
    }

    public record EntryContentFact(Kind kind, String id, Verb verb, boolean fixed, GrantScope scope, String ownerId, String label) {}
    public record EntryContentCandidates(String entryId, List<EntryContentFact> objects) {}
    public record EntryOpeningResult(List<String> granted, List<String> pending) {
        public static EntryOpeningResult empty() {
            return new EntryOpeningResult(List.of(), List.of());
        }
    }

    @Transactional
    public EntryOpeningResult grantInitialEntries(SubjectContext publisher, Set<String> entryIds,
            List<EntryContentCandidates> candidates, Map<String, String> changeSequences) {
        if (entryIds.isEmpty()) return EntryOpeningResult.empty();
        String domain = publisher.identity().domainId();
        String policyId = store.domainPolicy(domain).policyId();
        boolean mayManage = authorization.decide(publisher, new Management(CHANGE)).allowed();
        var restrictions = store.objectGrantRestrictions(domain, policyId);
        var existing = new LinkedHashSet<>(store.policyObjectGrants(domain, policyId));
        var entries = entryIds.stream().map(id -> new ObjectTarget(domain, Kind.ENTRY, id)).toList();
        var granted = new LinkedHashMap<ObjectGrant, String>();
        var pending = new LinkedHashMap<ObjectGrant, String>();
        var proposals = new ArrayList<PendingGrant>();
        for (var candidate : candidates) {
            if (!entryIds.contains(candidate.entryId()))
                throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "Opening candidates must belong to the requested entries.");
            var entry = new ObjectTarget(domain, Kind.ENTRY, candidate.entryId());
            for (var object : candidate.objects()) {
                if (object.fixed() || restrictions.containsKey(object.verb())) continue;
                var target = new ObjectTarget(domain, object.kind(), object.id());
                var grant = new ObjectGrant(policyId, target, object.verb(), object.scope());
                if (existing.stream().anyMatch(prior -> prior.target().equals(target) && prior.verb() == object.verb())) continue;
                if (mayManage || ownsShareableDefinition(publisher, target, object.ownerId())) {
                    granted.put(grant, object.label());
                } else {
                    pending.put(grant, object.label());
                    proposals.add(new PendingGrant(0, "application", changeSequences.get(entry.id()),
                            publisher.identity().userId(), entry, new ObjectGrant(policyId, target, object.verb(), null)));
                }
            }
        }
        grantEntries(domain, policyId, entries, List.copyOf(granted.keySet()));
        proposals.forEach(store::addPendingGrant);
        return new EntryOpeningResult(List.copyOf(granted.values()), List.copyOf(pending.values()));
    }

    private boolean ownsShareableDefinition(SubjectContext publisher, ObjectTarget target, String workbenchOwner) {
        var facts = switch (target.kind()) {
            case PANEL, PROJECTION, COMPONENT, AGENT -> new OwnerFacts(workbenchOwner, DefinitionState.PUBLISHED);
            case ACTION -> {
                var row = actions.queryById(target.id());
                var action = row == null ? null : (Action) row[0];
                yield action != null && target.domainId().equals(action.getDomainId()) ? ActionAuthorization.ownership(action) : null;
            }
            case METRIC -> {
                var row = metrics.queryById(target.id(), target.domainId());
                yield row == null ? null : CapabilityDefinitions.access((MetricView) row[0], Verb.EDIT).ownerFacts();
            }
            case READ_FUNCTION -> {
                var function = functions.queryById(target.id());
                yield function != null && target.domainId().equals(function.getDomainId())
                        && CapabilityDefinitions.functionKind(function.getOperation()) == target.kind()
                        ? CapabilityDefinitions.access(function, Verb.EDIT).ownerFacts() : null;
            }
            case WORKFLOW -> {
                var workflow = workflows.queryById(target.id());
                yield workflow != null && target.domainId().equals(workflow.getDomainId())
                        ? CapabilityDefinitions.access(workflow, Verb.EDIT).ownerFacts() : null;
            }
            default -> throw new IllegalArgumentException("Unsupported entry dependency kind " + target.kind());
        };
        return facts != null && facts.state() == DefinitionState.PUBLISHED
                && OwnershipAdmission.decide(publisher.identity().userId(), target.kind(), Verb.EDIT, facts, false)
                    == OwnershipAdmission.Result.ALLOWED;
    }

    @Transactional
    public void revokeEntries(SubjectContext ctx, String policyId, List<ObjectTarget> entries,
            List<ObjectGrant> removedObjects) {
        requireManagement(ctx, CHANGE);
        var domainId = ctx.identity().domainId();
        var toRevoke = new LinkedHashSet<ObjectGrant>();
        for (var entry : entries) {
            if (!domainId.equals(entry.domainId()) || entry.kind() != Kind.ENTRY)
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Each removed entry must belong to the policy domain.");
            toRevoke.add(new ObjectGrant(policyId, entry, Verb.ENTER, null));
        }
        for (var objectGrant : removedObjects) {
            if (!domainId.equals(objectGrant.target().domainId()) || !policyId.equals(objectGrant.policyId()))
                throw new ResponseStatusException(HttpStatus.FORBIDDEN, "The policy and object must be in your domain.");
            if (objectGrant.target().kind() == Kind.ENTRY)
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Entries are removed through the entry list.");
            toRevoke.add(objectGrant);
        }
        for (var grant : toRevoke) {
            store.revokeObject(grant);
        }
    }

    public Set<String> policyRoleIds(SubjectContext ctx, String policyId) {
        requireManagement(ctx, READ);
        return store.policyRoleIds(ctx.identity().domainId(), policyId);
    }

    public List<PendingGrant> listPending(SubjectContext ctx, String policyId) {
        requireManagement(ctx, READ);
        return store.pendingGrants(ctx.identity().domainId(), policyId);
    }

    public void resolvePending(SubjectContext ctx, String policyId, long id, boolean confirm, GrantScope selection) {
        requireManagement(ctx, CHANGE);
        var domainId = ctx.identity().domainId();
        GrantScope scope = null;
        if (confirm) {
            var grant = store.pendingGrant(domainId, policyId, id).grant();
            scope = grant.scope() == null ? selection : grant.scope();
            if (selection != null && !selection.equals(scope))
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "The selected scope differs from the proposed scope.");
            requireGrant(grant.target().kind(), grant.target().id(), grant.verb(), scope, false);
            requireActionScope(new ObjectGrant(policyId, grant.target(), grant.verb(), scope));
        }
        store.resolvePendingGrant(domainId, policyId, id, confirm, scope);
    }

    private void requireManagement(SubjectContext ctx, String operation) {
        var decision = authorization.decide(ctx, new Management(operation));
        if (!decision.allowed()) throw new ResponseStatusException(HttpStatus.FORBIDDEN, decision.reason());
    }

    private static void requireObjectGrantShape(ObjectGrant grant) {
        requireGrant(grant.target().kind(), grant.target().id(), grant.verb(), grant.scope(), false);
    }

    private void requireActionScope(ObjectGrant grant) {
        if (grant.verb() != Verb.EXECUTE) return;
        var target = grant.target();
        var row = actions.queryById(target.id());
        if (row == null || !target.domainId().equals(((Action) row[0]).getDomainId()))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "The action must exist in the policy domain.");
        Action action = (Action) row[0];
        requirePublishedActionScope(action.getStatus(), action.getTarget(),
                () -> admin.getJSONRule(target.domainId()), grant.scope());
    }

    private static void requirePublishedActionScope(String status, ActionTarget target,
            Supplier<Map<String, Object>> rules, GrantScope scope) {
        if (!Action.STATUS_PUBLISHED.equals(status))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "The action must be published.");
        var rule = rules.get();
        if (target != null) target.definition(rule);
        scope.requireTarget(target, rule);
    }

    private static boolean validVerb(Kind kind, Verb verb) {
        return switch (kind) {
            case ENTRY -> verb == Verb.ENTER;
            case PANEL, PROJECTION, COMPONENT, APPLICATION -> Set.of(Verb.USE, Verb.EDIT, Verb.CREATE).contains(verb);
            case AGENT, METRIC, READ_FUNCTION, WORKFLOW, WRITE_FUNCTION, TRIGGER -> Set.of(Verb.USE, Verb.VIEW, Verb.EDIT, Verb.CREATE).contains(verb);
            case SKILL -> false;
            case ACTION -> Set.of(Verb.VIEW, Verb.EDIT, Verb.CREATE, Verb.EXECUTE).contains(verb);
        };
    }

    static void requireGrant(Kind kind, String id, Verb verb, GrantScope scope, boolean candidate) {
        if (kind == null || verb == null || !validVerb(kind, verb)
                || id == null || (verb == Verb.CREATE ? !id.isEmpty() : id.isBlank())
                || (verb == Verb.EXECUTE ? scope == null && !candidate : scope != null))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,
                    "Invalid target_kind, target_key, verb or scope: " + kind + "/" + id + "/" + verb + "/" + scope);
    }
}
