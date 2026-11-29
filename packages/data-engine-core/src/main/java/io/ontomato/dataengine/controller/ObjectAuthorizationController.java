package io.ontomato.dataengine.controller;

import static io.ontomato.dataengine.service.authorization.AuthorizationTypes.*;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.agent.AgentHttpException;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.IdentityPrincipalDirectory;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.QueryGrantService;
import io.ontomato.dataengine.service.WorkbenchServiceAuthentication;
import io.ontomato.dataengine.service.authorization.AuthorizationPolicies;
import io.ontomato.dataengine.service.authorization.AuthorizationPolicies.ObjectAccessPolicies;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess.Owned;
import io.ontomato.dataengine.service.authorization.DefinitionFirstPublication.Selection;
import io.ontomato.dataengine.service.authorization.AuthorizationService.*;
import jakarta.servlet.http.HttpServletRequest;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;
import java.util.function.Supplier;
import org.springframework.context.annotation.Bean;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.http.HttpStatus;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@Owned
public final class ObjectAuthorizationController {
    public static final String DECIDE_BATCH = "/authorization/objects/decide-batch";
    public static final String READ_RANGES = "/authorization/objects/read-ranges";
    private static final Set<Kind> CATALOGUE_KINDS = Set.of(Kind.PANEL, Kind.PROJECTION, Kind.AGENT);
    public static final String FIRST_PUBLICATION = "/authorization/objects/first-publication";
    public static final String AGENT_ACCESS = "/authorization/objects/agent-access";
    public static final String SKILL_EDITOR_ACCESS = "/authorization/objects/skill-editor-access";
    public static final String AGENT_LEVEL = "/authorization/objects/agent-level";
    public static final String DOMAIN_USE = "/authorization/objects/domain-use";
    public static final String RETIRE = "/authorization/objects/retire";
    public static final String PRODUCT_ACCESS = "/authorization/objects/product-access";
    public static final String PRODUCT_GRANT = "/authorization/objects/product-grant";
    public static final String PRODUCT_DOMAIN_USE = "/authorization/objects/product-domain-use";

    public record DecisionInput(ObjectTarget target, Verb verb, OwnerFacts ownerFacts, Kind create) {}
    public record BatchInput(List<DecisionInput> requests) {}
    public record BatchResult(List<Decision> decisions) {}
    public record RangesInput(Kind kind, Set<Verb> verbs) {}
    public record RangesResult(Map<Verb, ObjectVisibilityRange> ranges) {}
    public record PublicationInput(ObjectTarget target, OwnerFacts ownerFacts, Selection access) {}
    public record PublicationResult(AuthorizationPolicies.PublicationStatus status) {}
    public record AgentInput(ObjectTarget target, OwnerFacts ownerFacts) {}
    private record ProductRecordInput(ObjectTarget target, OwnerFacts ownerFacts, boolean details) {}
    public record SkillEditorAccessInput(String agentTarget, ObjectTarget target, OwnerFacts ownerFacts) {}
    public record AgentLevelInput(ObjectTarget target, OwnerFacts ownerFacts, String policyId,
                                  @JsonProperty(value = "level", required = true) Verb level) {}
    public record DomainUseInput(ObjectTarget target, OwnerFacts ownerFacts, Boolean shared) {}
    public record ProductGrantInput(ObjectTarget target, OwnerFacts ownerFacts, String policyId, Verb verb, Boolean remove) {}

    private final WorkbenchServiceAuthentication workbench;
    private final IdentityService identity;
    private final AuthorizationService authorization;
    private final AuthorizationPolicies policies;

    public ObjectAuthorizationController(WorkbenchServiceAuthentication workbench, IdentityService identity,
            AuthorizationService authorization, AuthorizationPolicies policies) {
        this.workbench = workbench;
        this.identity = identity;
        this.authorization = authorization;
        this.policies = policies;
    }

    @PostMapping(DECIDE_BATCH)
    public BatchResult decideBatch(HttpServletRequest request, @RequestBody BatchInput input) {
        var actor = actor(request);
        if (input.requests() == null) throw badRequest("A requests array is required.");
        var operations = input.requests().stream().map(item -> operation(actor, item)).toList();
        return new BatchResult(authorization.decideBatch(authorization.resolveSubject(actor), operations));
    }

    @Owned
    @PostMapping(READ_RANGES)
    public RangesResult readRanges(HttpServletRequest request, @RequestBody RangesInput input) {
        var actor = actor(request);
        if (input.kind() == null || !CATALOGUE_KINDS.contains(input.kind()) || input.verbs() == null || input.verbs().isEmpty())
            throw badRequest("A catalogue object kind and its access verbs are required.");
        input.verbs().forEach(verb -> AuthorizationPolicies.requireObjectReadVerb(input.kind(), verb));
        return new RangesResult(authorization.readObjectRanges(authorization.resolveSubject(actor), input.kind(), input.verbs()));
    }

    @PostMapping(FIRST_PUBLICATION)
    public PublicationResult firstPublication(HttpServletRequest request, @RequestBody PublicationInput input) {
        var actor = actor(request);
        requireFacts(actor, input.target(), input.ownerFacts());
        var access = input.access();
        if (access == null) throw badRequest("Select domain access or supply an object policy ID.");
        return new PublicationResult(policies.firstPublication(authorization.resolveSubject(actor),
                input.target(), input.ownerFacts(), access.policyId()));
    }

    @PostMapping(AGENT_ACCESS)
    public AuthorizationPolicies.AgentAccess agentAccess(HttpServletRequest request, @RequestBody AgentInput input) {
        var actor = actor(request);
        requireFacts(actor, input.target(), input.ownerFacts());
        return policies.agentAccess(authorization.resolveSubject(actor), input.target(), input.ownerFacts());
    }

    /**
     * Fact behind platform:Skill/editorAccess: a draft requires AGENT CREATE, while an existing agent target requires
     * EDIT on that agent. The caller supplies the agent object's current owner facts because assistant agent rows are
     * owned by the workbench store, not by this service.
     */
    @PostMapping(SKILL_EDITOR_ACCESS)
    public Decision skillEditorAccess(HttpServletRequest request, @RequestBody SkillEditorAccessInput input) {
        var actor = actor(request);
        return skillEditorAccess(input, actor, () -> authorization.resolveSubject(actor));
    }

    @Bean
    WorkbenchPanelRead skillEditorAccessRead(ObjectMapper json) {
        return new WorkbenchPanelRead("platform:Skill", "editorAccess", (subject, parameters) ->
            skillEditorAccess(json.convertValue(parameters, SkillEditorAccessInput.class), subject.identity(), () -> subject));
    }

    private Decision skillEditorAccess(SkillEditorAccessInput input, VerifiedIdentity actor, Supplier<SubjectContext> subject) {
        if (input == null || blank(input.agentTarget())) throw badRequest("An agentTarget is required.");
        Request operation;
        if ("draft".equals(input.agentTarget())) {
            if (input.target() != null || input.ownerFacts() != null)
                throw badRequest("A draft skill editor access check cannot include an object target or owner facts.");
            operation = new Create(Kind.AGENT);
        } else {
            if (input.target() == null || input.target().kind() != Kind.AGENT || !input.agentTarget().equals(input.target().id()))
                throw badRequest("An existing agentTarget must identify the same AGENT object target.");
            requireFacts(actor, input.target(), input.ownerFacts());
            operation = new ObjectAccess(input.target(), Verb.EDIT, input.ownerFacts());
        }
        return authorization.decide(subject.get(), operation);
    }

    @PostMapping(AGENT_LEVEL)
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void agentLevel(HttpServletRequest request, @RequestBody AgentLevelInput input) {
        var actor = actor(request);
        requireFacts(actor, input.target(), input.ownerFacts());
        if (blank(input.policyId())) throw badRequest("An object policy ID is required.");
        policies.replaceAgentLevel(authorization.resolveSubject(actor), input.policyId(), input.target(),
                input.level(), input.ownerFacts());
    }

    @PostMapping(DOMAIN_USE)
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void domainUse(HttpServletRequest request, @RequestBody DomainUseInput input) {
        var actor = actor(request);
        requireFacts(actor, input.target(), input.ownerFacts());
        if (input.shared() == null) throw badRequest("A shared flag is required.");
        policies.setAgentDomainUse(authorization.resolveSubject(actor), input.target(), input.ownerFacts(), input.shared());
    }

    @ExceptionHandler(HttpMessageNotReadableException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public void malformedBody() {}

    @PostMapping(RETIRE)
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void retire(HttpServletRequest request, @RequestBody AgentInput input) {
        var actor = actor(request);
        requireFacts(actor, input.target(), input.ownerFacts());
        policies.retireObject(authorization.resolveSubject(actor), input.target(), input.ownerFacts());
    }

    @PostMapping(PRODUCT_ACCESS)
    public AuthorizationPolicies.ObjectAccessPolicies productAccess(HttpServletRequest request, @RequestBody AgentInput input) {
        var actor = actor(request);
        requireFacts(actor, input.target(), input.ownerFacts());
        return policies.productAccess(authorization.resolveSubject(actor), input.target(), input.ownerFacts());
    }

    @Bean
    WorkbenchPanelRead productPanelCreateForm() {
        return productCreateForm("platform:ProductPanel", Kind.PANEL);
    }

    @Bean
    WorkbenchPanelRead productProjectionCreateForm() {
        return productCreateForm("platform:ProductProjection", Kind.PROJECTION);
    }

    private WorkbenchPanelRead productCreateForm(String type, Kind kind) {
        return new WorkbenchPanelRead(type, "createForm", (subject, parameters) -> {
            var decision = authorization.decide(subject, new Create(kind));
            if (!decision.allowed()) throw new AgentHttpException(403, decision.code(), decision.reason());
            return true;
        });
    }

    @Bean
    WorkbenchPanelRead productPanelGrants(ObjectMapper json) {
        return productGrantRead("platform:ProductPanel", Kind.PANEL, "grants", json, access -> access);
    }

    @Bean
    WorkbenchPanelRead productProjectionGrants(ObjectMapper json) {
        return productGrantRead("platform:ProductProjection", Kind.PROJECTION, "grants", json, access -> access);
    }

    @Bean
    WorkbenchPanelRead productPanelGrantRows(ObjectMapper json, LangService messages) {
        return productGrantRows("platform:ProductPanel", Kind.PANEL, "application", json, messages);
    }

    @Bean
    WorkbenchPanelRead productProjectionGrantRows(ObjectMapper json, LangService messages) {
        return productGrantRows("platform:ProductProjection", Kind.PROJECTION, "projection", json, messages);
    }

    private WorkbenchPanelRead productGrantRows(String type, Kind kind, String catalogue, ObjectMapper json,
            LangService messages) {
        return productGrantRead(type, kind, "grantRows", json, access -> {
            var locale = LocaleContextHolder.getLocale().toLanguageTag();
            return AuthorizationPolicies.productGrantRows(access, type,
                    key -> messages.get(locale, "panels.productCatalog." + catalogue + "." + key));
        });
    }

    private WorkbenchPanelRead productGrantRead(String type, Kind kind, String name, ObjectMapper json,
            Function<ObjectAccessPolicies, ?> answer) {
        return new WorkbenchPanelRead(type, name, (subject, parameters) -> {
            var input = json.convertValue(parameters, AgentInput.class);
            requireFacts(subject.identity(), input.target(), input.ownerFacts());
            if (input.target().kind() != kind) throw badRequest("Mismatched product kind.");
            return answer.apply(policies.productAccess(subject, input.target(), input.ownerFacts()));
        });
    }

    @Bean
    WorkbenchPanelRead productPanelRecord(ObjectMapper json, IdentityPrincipalDirectory principals) {
        return productRecord("platform:ProductPanel", Kind.PANEL, json, principals);
    }

    @Bean
    WorkbenchPanelRead productProjectionRecord(ObjectMapper json, IdentityPrincipalDirectory principals) {
        return productRecord("platform:ProductProjection", Kind.PROJECTION, json, principals);
    }

    private WorkbenchPanelRead productRecord(String type, Kind kind, ObjectMapper json,
            IdentityPrincipalDirectory principals) {
        return new WorkbenchPanelRead(type, "record", (subject, parameters) -> {
            var input = json.convertValue(parameters, ProductRecordInput.class);
            var target = input.target();
            var facts = input.ownerFacts();
            requireFacts(subject.identity(), target, facts);
            if (target.kind() != kind) throw badRequest("Mismatched product kind.");
            var access = policies.productRecordAccess(subject, target, facts, input.details());
            var result = new LinkedHashMap<String, Object>();
            result.put("editable", access.editable());
            if (access.shared() != null) result.put("shared", access.shared());
            if (input.details() && facts.ownerId() != null) {
                var label = principals.principalNames(target.domainId(), List.of(facts.ownerId())).get(facts.ownerId());
                if (label != null) result.put("ownerLabel", label);
            }
            return result;
        });
    }

    @PostMapping(PRODUCT_GRANT)
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void productGrant(HttpServletRequest request, @RequestBody ProductGrantInput input) {
        var actor = actor(request);
        requireFacts(actor, input.target(), input.ownerFacts());
        if (blank(input.policyId()) || input.remove() == null)
            throw badRequest("The policy ID and removal intent are required.");
        policies.changeProductAccess(authorization.resolveSubject(actor), input.target(), input.ownerFacts(),
                input.policyId(), input.verb(), input.remove());
    }

    @PostMapping(PRODUCT_DOMAIN_USE)
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void productDomainUse(HttpServletRequest request, @RequestBody DomainUseInput input) {
        var actor = actor(request);
        requireFacts(actor, input.target(), input.ownerFacts());
        if (input.shared() == null) throw badRequest("A shared flag is required.");
        policies.setProductDomainUse(authorization.resolveSubject(actor), input.target(), input.ownerFacts(), input.shared());
    }

    private VerifiedIdentity actor(HttpServletRequest request) {
        workbench.authenticate(request);
        if (request.getAttribute(QueryGrantService.ATTRIBUTE) != null)
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED, "Normal user authentication is required.");
        var user = identity.getCurrentUser();
        if (user == null || !user.isEnable() || blank(user.getId()) || blank(user.getDomainId()))
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED, "An active user in a domain is required.");
        return new VerifiedIdentity(user.getDomainId(), identity.workbenchSubjectId(user), QueryGrantService.limit(request));
    }

    private static Request operation(VerifiedIdentity actor, DecisionInput item) {
        if (item == null) throw badRequest("An object operation is required.");
        if (item.create() != null) {
            if (item.target() != null || item.verb() != null || item.ownerFacts() != null)
                throw badRequest("A create operation cannot include an object target, verb or owner facts.");
            AuthorizationPolicies.requireCreateDecision(item.create());
            return new Create(item.create());
        }
        requireFacts(actor, item.target(), item.ownerFacts());
        AuthorizationPolicies.requireObjectDecision(item.target().kind(), item.target().id(), item.verb());
        return new ObjectAccess(item.target(), item.verb(), item.ownerFacts());
    }

    private static void requireFacts(VerifiedIdentity actor, ObjectTarget target, OwnerFacts facts) {
        if (target == null || blank(target.domainId()) || target.kind() == null || blank(target.id()) || facts == null)
            throw badRequest("An object target with its domain and owner facts is required.");
        if (!actor.domainId().equals(target.domainId()))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "The object must be in your domain.");
        if ((facts.ownerId() != null && facts.ownerId().isBlank()) || facts.coauthorIds().stream().anyMatch(String::isBlank)
                || (facts.state() == DefinitionState.DRAFT && facts.ownerId() == null && facts.coauthorIds().isEmpty()))
            throw badRequest("Invalid object owner facts.");
    }

    private static boolean blank(String value) {
        return value == null || value.isBlank();
    }

    private static ResponseStatusException badRequest(String reason) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, reason);
    }
}
