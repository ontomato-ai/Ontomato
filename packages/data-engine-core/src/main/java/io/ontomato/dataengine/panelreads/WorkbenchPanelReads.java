package io.ontomato.dataengine.panelreads;

import static io.ontomato.dataengine.panelreads.WorkbenchPanelReadsController.*;
import static io.ontomato.dataengine.service.authorization.AuthorizationTypes.*;
import static java.util.concurrent.TimeUnit.MILLISECONDS;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.ontomato.dataengine.applications.ApplicationCatalog;
import io.ontomato.dataengine.applications.ApplicationCatalog.PanelReadRegistration;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dataAdapter.DslContractViolationException;
import io.ontomato.dataengine.service.DataPermissionLookup;
import io.ontomato.dataengine.service.OntologyModelException;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.PythonRows;
import io.ontomato.dataengine.service.QueryAccessService;
import io.ontomato.dataengine.service.QueryAccessService.Access;
import io.ontomato.dataengine.service.agent.AgentHttpException;
import io.ontomato.dataengine.service.agent.AgentExecutionScope;
import io.ontomato.dataengine.service.agent.OntologyAgentAccess.CallerScope;
import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import io.ontomato.dataengine.service.authorization.AuthorizationPolicies;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Decision;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Entry;
import io.ontomato.dataengine.service.authorization.AuthorizationService.ObjectAccess;
import io.ontomato.dataengine.service.authorization.AuthorizationService.ObjectVisibilityRange;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import io.ontomato.dataengine.schedules.ScheduleException;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeoutException;
import java.util.function.BiFunction;
import java.util.function.Function;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import lombok.extern.slf4j.Slf4j;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.TransactionSystemException;
import org.springframework.transaction.TransactionTimedOutException;
import org.springframework.web.server.ResponseStatusException;

@Service
@Slf4j
final class WorkbenchPanelReads {
    private static final long DEFAULT_TIMEOUT_MS = 600_000;
    private static final Object ADMITTED = new Object();
    private static final Set<Kind> CATALOGUE_KINDS = Set.of(Kind.PANEL, Kind.PROJECTION, Kind.COMPONENT, Kind.AGENT);
    private static final String PLATFORM_CONVERSATION_PANEL_ID = "builtin-product-agents-conversation";
    private record ReadKey(String type, String name) {}
    private record PlacementAdmissions(BiFunction<String, String, PanelReadRegistration> registrations,
                                       Map<ObjectTarget, Decision> entryDecisions) {}
    private record EntryAdmission(PanelReadRegistration registration, ItemResult refusal) {}

    private final ApplicationCatalog applications;
    private final AuthorizationService authorization;
    private final WorkbenchPanelReadExecutor executor;
    private final QueryAccessService queries;
    private final AgentExecutionScope executionScope;
    private final DataPermissionLookup dataPermissions;
    private final ObjectMapper json;
    private final Map<ReadKey, WorkbenchReadRegistration> handlers;

    WorkbenchPanelReads(ApplicationCatalog applications, AuthorizationService authorization,
                        WorkbenchPanelReadExecutor executor, QueryAccessService queries, AgentExecutionScope executionScope,
                        DataPermissionLookup dataPermissions, ObjectMapper json, List<WorkbenchReadRegistration> handlers) {
        this.applications = applications;
        this.authorization = authorization;
        this.executor = executor;
        this.queries = queries;
        this.executionScope = executionScope;
        this.dataPermissions = dataPermissions;
        this.json = json;
        this.handlers = handlers.stream().collect(Collectors.toUnmodifiableMap(
            handler -> new ReadKey(handler.type(), handler.name()), Function.identity()));
    }

    OpenResult open(Open request, SubjectContext subject, Viewer viewer) {
        var entry = request.entry();
        if (entry == null || !(entry.path() == null
                ? !blank(entry.applicationId()) && !blank(entry.useId())
                : !blank(entry.path()) && entry.applicationId() == null && entry.useId() == null))
            throw badRequest("An entry path or applicationId/useId is required");
        var resolved = applications.openPanelEntry(entry.path(), entry.applicationId(), entry.useId(), subject);
        return new OpenResult(resolved, ranges(subject, request.visibleKinds()), viewer);
    }

    LocateResult locate(Locate request, Viewer viewer) {
        if (request.entries() == null) throw badRequest("An entries array is required");
        if (request.entries().isEmpty()) return new LocateResult(viewer, List.of());
        var registrations = applications.panelReadRegistrations(viewer.domainId());
        var locations = new ArrayList<LocatedEntry>();
        for (var key : request.entries()) {
            if (key == null || blank(key.applicationId()) || blank(key.useId())) {
                locations.add(new LocatedEntry("error", null, 400, null, "An applicationId and useId are required"));
                continue;
            }
            PanelReadRegistration entry;
            try {
                entry = registrations.apply(key.applicationId(), key.useId());
            } catch (ResponseStatusException e) {
                locations.add(new LocatedEntry("error", null, e.getStatusCode().value(), null, e.getReason()));
                continue;
            }
            locations.add(new LocatedEntry("ready", entry, null, null, null));
        }
        return new LocateResult(viewer, locations);
    }

    /** Admits an entry using the same registration and entry-decision function as panel member reads. */
    AdmitEntryResult admitEntry(AdmitEntry request, SubjectContext subject, Viewer viewer) {
        if (blank(request.applicationId()) || blank(request.useId()))
            throw badRequest("An applicationId and useId are required");
        var placements = new PlacementAdmissions(applications.panelReadRegistrations(subject.identity().domainId()),
            new ConcurrentHashMap<>());
        var admission = admitEntryPlacement(subject, request.applicationId(), request.useId(), placements, false);
        if (admission.refusal() != null)
            return new AdmitEntryResult(viewer, admission.refusal().status(), admission.refusal().code(), admission.refusal().error());
        return new AdmitEntryResult(viewer, Status.READY, null, null);
    }

    private WorkbenchReadRegistration registeredHandler(Call call) {
        return call == null ? null : handlers.get(new ReadKey(call.type(), call.name()));
    }

    ReadResult read(Read batch, SubjectContext subject, Viewer viewer, User user, long start, Locale locale, String language,
            String caller) {
        var livePermission = new FutureTask<>(() -> dataPermissions.getDataPermission(user.getId(), user.getDomainId()));
        FutureTask<CallerScope> callerScope = caller == null ? null
            : new FutureTask<>(() -> executionScope.captureCallerScope(caller, user));
        var queryAccess = new FutureTask<>(() -> {
            var access = queries.captureLivePanelAccess(user, () -> capture(livePermission));
            return callerScope == null ? access : capture(callerScope).queryAccess(access);
        });
        var placements = batch.reads().stream().anyMatch(item -> item != null && !direct(item))
            ? new PlacementAdmissions(applications.panelReadRegistrations(subject.identity().domainId()),
                new ConcurrentHashMap<>()) : null;
        var tasks = batch.reads().stream()
            .map(item -> plan(subject, item, placements, start, locale, livePermission, queryAccess, language, callerScope, user)).toList();
        return new ReadResult(viewer, tasks.stream().map(Supplier::get).toList());
    }

    private Supplier<ItemResult> plan(SubjectContext subject, ReadItem item,
            PlacementAdmissions placements, long start, Locale locale,
            FutureTask<UserDataPermission> livePermission, FutureTask<Access> queryAccess, String language,
            FutureTask<CallerScope> callerScope, User user) {
        if (item == null || item.timeoutMs() != null && (item.timeoutMs() <= 0 || item.timeoutMs() > DEFAULT_TIMEOUT_MS))
            return () -> failed(Status.ERROR, "PANEL_READ_INVALID", "Invalid read item or timeout");
        var handler = registeredHandler(item.call());
        boolean scoped = callerScope != null;
        if (handler instanceof WorkbenchPanelRead.Query query
                && query.execution() == WorkbenchPanelRead.QueryExecution.REQUEST_THREAD)
            return () -> readQuery(subject, item, placements, query, queryAccess, language, scoped);
        long timeout = item.timeoutMs() == null ? DEFAULT_TIMEOUT_MS : item.timeoutMs();
        long deadline = start + MILLISECONDS.toNanos(timeout);
        if (handler instanceof WorkbenchPanelRead.Query || handler instanceof PreparedMetadataRead
                || handler instanceof WorkbenchPanelRead metadata && (metadata.requiresLiveData()
                    || scoped && metadata.handler() instanceof WorkbenchPanelRead.CallerScopedHandler))
            return planCapturedMetadata(subject, item, placements, handler, livePermission, queryAccess, locale, language, deadline,
                callerScope, user);
        var result = executor.submit(deadline,
            () -> readMetadata(subject, item, placements, locale, (WorkbenchPanelRead) handler, scoped, user))
            .exceptionally(failure -> itemFailure(failure, false));
        return result::join;
    }

    private ItemResult readQuery(SubjectContext subject, ReadItem item,
            PlacementAdmissions placements,
            WorkbenchPanelRead.Query handler, FutureTask<Access> queryAccess, String language, boolean scoped) {
        try {
            var admission = admit(subject, item, placements, handler, scoped);
            if (admission.status() != Status.READY) return admission;
            return invokeQuery(capture(queryAccess), item, handler, language, admission);
        } catch (Exception failure) {
            return captureFailure(failure, true);
        }
    }

    private Supplier<ItemResult> planCapturedMetadata(SubjectContext subject, ReadItem item,
            PlacementAdmissions placements,
            WorkbenchReadRegistration handler, FutureTask<UserDataPermission> livePermission, FutureTask<Access> queryAccess,
            Locale locale, String language, long deadline,
            FutureTask<CallerScope> callerScope, User user) {
        boolean queryRead = handler instanceof WorkbenchPanelRead.Query;
        try {
            var admission = admit(subject, item, placements, handler, callerScope != null);
            if (admission.status() != Status.READY) return () -> admission;
            if (handler instanceof WorkbenchPanelRead.Query query) {
                var access = capture(queryAccess);
                var result = executor.submit(deadline, () -> {
                    try {
                        if (callerScope != null && access.expiresAt() <= System.currentTimeMillis())
                            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED, "The user credential expired");
                        return invokeQuery(access, item, query, language, admission);
                    } catch (Exception failure) {
                        throw new CompletionException(failure);
                    }
                }).exceptionally(failure -> itemFailure(failure, true));
                return result::join;
            }
            if (handler instanceof PreparedMetadataRead prepared) {
                var work = prepared.prepare(subject, item.call().parameters(), deadline, () -> capture(queryAccess));
                var result = executor.enqueue(deadline, () -> invokeMetadata(locale, admission, work))
                    .exceptionally(failure -> itemFailure(failure, false));
                return result::join;
            }
            var read = (WorkbenchPanelRead) handler;
            var captured = read.requiresLiveData() ? subject.withLiveDataPermission(capture(livePermission)) : subject;
            var scope = callerScope == null ? null : capture(callerScope);
            var result = executor.submit(deadline, () -> invokeMetadata(locale, admission,
                    () -> invokeOwner(read, captured, item.call(), scope, user)))
                .exceptionally(failure -> itemFailure(failure, false));
            return result::join;
        } catch (Exception failure) {
            var result = captureFailure(failure, queryRead);
            return () -> result;
        }
    }

    private static <T> T capture(FutureTask<T> facts) throws InterruptedException, ExecutionException {
        // Capture on the originating request thread after admission.
        facts.run();
        return facts.get();
    }

    private static ItemResult invokeQuery(Access access, ReadItem item, WorkbenchPanelRead.Query handler,
            String language, ItemResult admission) throws Exception {
        return answered(handler.handler().read(access, item.call().parameters(), language), admission);
    }

    static ItemResult captureFailure(Throwable failure, boolean query) {
        if (failure instanceof InterruptedException) Thread.currentThread().interrupt();
        return itemFailure(failure, query);
    }

    private ItemResult readMetadata(SubjectContext subject, ReadItem item,
            PlacementAdmissions placements, Locale locale,
            WorkbenchPanelRead handler, boolean scoped, User user) {
        var admission = admit(subject, item, placements, handler, scoped);
        if (admission.status() != Status.READY || handler == null) return admission;
        return invokeMetadata(locale, admission, () -> invokeOwner(handler, subject, item.call(), null, user));
    }

    private Object invokeOwner(WorkbenchPanelRead registration, SubjectContext subject, Call call, CallerScope scope, User user) {
        if (call.action() == ReadAction.ADMIT) {
            registration.appendAdmission().admit(subject, call.parameters());
            return ADMITTED;
        }
        if (call.action() == ReadAction.APPEND) {
            registration.appendAdmission().admit(subject, call.parameters());
            return registration.appendHandler().append(subject, call.parameters(), call.position());
        }
        var owner = registration.handler();
        var rowOperations = call.rowOperations() == null ? List.<String>of() : call.rowOperations();
        if (!rowOperations.isEmpty()) {
            if (scope != null && owner instanceof WorkbenchPanelRead.CallerScopedRowOperationsHandler scopedRowOwner)
                return scopedRowOwner.read(subject, call.parameters(), rowOperations,
                    executionScope.callerTarget(scope, user, subject.liveDataPermission()));
            return ((WorkbenchPanelRead.RowOperationsHandler) owner).read(subject, call.parameters(), rowOperations);
        }
        if (scope != null && owner instanceof WorkbenchPanelRead.CallerScopedHandler scopedOwner)
            return scopedOwner.read(subject, call.parameters(), executionScope.callerTarget(scope, user, subject.liveDataPermission()));
        return owner.read(subject, call.parameters());
    }

    private static ItemResult invokeMetadata(Locale locale, ItemResult admission, Supplier<Object> read) {
        LocaleContextHolder.setLocale(locale);
        try {
            return answered(read.get(), admission);
        } finally {
            LocaleContextHolder.resetLocaleContext();
        }
    }

    private static ItemResult answered(Object result, ItemResult admission) {
        if (result == ADMITTED) return new ItemResult(Status.READY, null, null, null, admission.visibility());
        if (result instanceof WorkbenchPanelRead.AppendBatch append)
            return new ItemResult(Status.READY, null, null, null, admission.visibility(), null,
                append.items(), append.next(), append.position(), append.gap(), append.readAfterMs(), null, null);
        if (result instanceof WorkbenchPanelRead.ValueResult value)
            return new ItemResult(Status.READY, null, null, value.payload(), admission.visibility(), null,
                null, null, null, null, null, value.rereadAfterMs(), value.sourceObjectTypes());
        Object payload = result;
        Object rowOperations = null;
        if (result instanceof WorkbenchPanelRead.RowOperationsResult rowResult) {
            payload = rowResult.payload();
            rowOperations = rowResult.rowOperations() == null || rowResult.rowOperations().isEmpty() ? null : rowResult.rowOperations();
        }
        return new ItemResult(payload == null ? Status.EMPTY : Status.READY, null, null, payload, admission.visibility(), rowOperations);
    }

    private ItemResult admit(SubjectContext subject, ReadItem item,
            PlacementAdmissions placements,
            WorkbenchReadRegistration handler, boolean scoped) {
        if (direct(item)) {
            var source = item.source();
            if (source.applicationId() != null || source.useId() != null || item.registration() != null || item.uses() != null)
                throw badRequest("A direct read carries no application or registration facts");
        } else {
            var refusal = admitPlacement(subject, item, placements);
            if (refusal != null) return refusal;
        }
        var visibility = item.visibleKinds() == null ? null : ranges(subject, item.visibleKinds());
        var call = item.call();
        if (call != null) {
            if (blank(call.type()) || blank(call.name()) || call.parameters() == null)
                throw badRequest("An owner read type, name and parameters are required");
            if (handler == null) return failed(Status.ERROR, "PANEL_READ_UNKNOWN", "The owner read is not registered");
            if (scoped && (call.action() != null || rejectsCallerScope(handler)))
                return failed(Status.FORBIDDEN, "PANEL_READ_SCOPE_UNSUPPORTED", "The owner read does not accept the caller scope");
            if (call.action() == null) {
                if (handler instanceof WorkbenchPanelRead read && read.handler() == null)
                    return failed(Status.ERROR, "PANEL_LIVE_READ_UNSUPPORTED", "The owner read does not support whole-value reads");
            } else {
                if (!(handler instanceof WorkbenchPanelRead read) || read.appendAdmission() == null || read.appendHandler() == null)
                    return failed(Status.ERROR, "PANEL_LIVE_READ_UNSUPPORTED", "The owner read does not support append delivery");
                if (call.rowOperations() != null && !call.rowOperations().isEmpty())
                    return failed(Status.ERROR, "PANEL_OPERATION_READ_UNAVAILABLE", "Append reads do not carry row operations");
            }
            if (call.action() == null && call.rowOperations() != null && !call.rowOperations().isEmpty()
                    && !(handler instanceof WorkbenchPanelRead read
                        && read.handler() instanceof WorkbenchPanelRead.RowOperationsHandler))
                return failed(Status.ERROR, "PANEL_OPERATION_READ_UNAVAILABLE", "The owner read does not carry row operations");
        }
        return new ItemResult(Status.READY, null, null, null, visibility);
    }

    private static boolean direct(ReadItem item) {
        return item.source() != null && item.source().kind() == SourceKind.DIRECT;
    }

    private static boolean rejectsCallerScope(WorkbenchReadRegistration handler) {
        return switch (handler) {
            case WorkbenchPanelRead.Query query -> !query.acceptsCallerScope();
            case PreparedMetadataRead prepared -> !prepared.acceptsCallerScope();
            case WorkbenchPanelRead read -> read.requiresLiveData() && !(read.handler() instanceof WorkbenchPanelRead.CallerScopedHandler);
        };
    }

    private EntryAdmission admitEntryPlacement(SubjectContext subject, String applicationId, String useId,
            PlacementAdmissions placements, boolean changedOnMissing) {
        PanelReadRegistration current;
        try {
            current = placements.registrations().apply(applicationId, useId);
        } catch (ResponseStatusException e) {
            if (e.getStatusCode().value() != 404) throw e;
            return new EntryAdmission(null, changedOnMissing
                ? changed()
                : failed(Status.EMPTY, "PANEL_ENTRY_NOT_FOUND", "Panel entry not found"));
        }
        var target = ApplicationCatalog.entryTarget(subject.identity().domainId(), current.applicationId(), current.use().id());
        var entry = placements.entryDecisions().computeIfAbsent(target, key -> authorization.decide(subject, new Entry(key)));
        if (!entry.allowed()) return new EntryAdmission(null, failed(Status.FORBIDDEN, entry.code(), entry.reason()));
        return new EntryAdmission(current, null);
    }

    private ItemResult admitPlacement(SubjectContext subject, ReadItem item,
            PlacementAdmissions placements) {
        var source = item.source();
        var prepared = item.registration();
        if (source == null || source.kind() == null || blank(source.applicationId()) || blank(source.useId())
                || prepared == null
                || source.kind() == SourceKind.FRAME && blank(prepared.framePanelId())
                || source.kind() == SourceKind.REGISTERED && blank(prepared.panelId()))
            throw badRequest("The registered source and its prepared entry facts are required");
        var entryAdmission = admitEntryPlacement(subject, source.applicationId(), source.useId(), placements, true);
        if (entryAdmission.refusal() != null) return entryAdmission.refusal();
        var current = entryAdmission.registration();
        if (!Objects.equals(prepared.panelId(), admittedPanelId(current))
                || !Objects.equals(prepared.framePanelId(), current.framePanelId())
                || !sameInputs(prepared.inputs(), admittedInputs(current))) return changed();

        if (item.uses() == null) throw badRequest("A uses array is required");
        for (var use : item.uses()) {
            if (use == null || use.target() == null || use.target().kind() == null || blank(use.target().id()) || use.ownerFacts() == null)
                throw badRequest("A USE target and its owner facts are required");
            AuthorizationPolicies.requireObjectDecision(use.target().kind(), use.target().id(), Verb.USE);
            var decision = authorization.decide(subject, new ObjectAccess(use.target(), Verb.USE, use.ownerFacts()));
            if (!decision.allowed()) return failed(Status.FORBIDDEN, decision.code(), decision.reason());
        }
        return null;
    }


    private static String admittedPanelId(PanelReadRegistration registration) {
        return registration.use().frameConversationEntry() ? PLATFORM_CONVERSATION_PANEL_ID : registration.use().panelId();
    }

    private static Map<String, Map<String, Object>> admittedInputs(PanelReadRegistration registration) {
        if (!registration.use().frameConversationEntry()) return registration.use().inputs();
        return Map.of("sessionApplicationId", Map.of("literal", registration.applicationId()));
    }

    private boolean sameInputs(Map<String, Map<String, Object>> prepared, Map<String, Map<String, Object>> current) {
        JsonNode supplied = json.valueToTree(prepared);
        JsonNode actual = json.valueToTree(current);
        // JSON numbers can round-trip through Node as 1 rather than 1.0. Object member order is not a fact.
        return supplied.equals((left, right) -> left.isNumber() && right.isNumber()
            ? left.decimalValue().compareTo(right.decimalValue()) : left.equals(right) ? 0 : 1, actual);
    }

    private Map<Kind, Map<Verb, ObjectVisibilityRange>> ranges(SubjectContext subject, List<VisibleKind> requested) {
        if (requested == null) return Map.of();
        var ranges = new EnumMap<Kind, Map<Verb, ObjectVisibilityRange>>(Kind.class);
        for (var item : requested) {
            if (item == null || item.kind() == null || !CATALOGUE_KINDS.contains(item.kind()) || item.verbs() == null
                    || item.verbs().isEmpty() || ranges.containsKey(item.kind()))
                throw badRequest("Each visibility kind must be a distinct catalogue kind with access verbs");
            item.verbs().forEach(verb -> AuthorizationPolicies.requireObjectReadVerb(item.kind(), verb));
            ranges.put(item.kind(), authorization.readObjectRanges(subject, item.kind(), item.verbs()));
        }
        return ranges;
    }

    private static ItemResult itemFailure(Throwable e, boolean query) {
        var cause = e;
        while (cause instanceof CompletionException || cause instanceof ExecutionException) cause = cause.getCause();
        if (cause instanceof TimeoutException || cause instanceof TransactionTimedOutException
                || cause instanceof QueryTimeoutException || postgresTimedOut(cause))
            return failed(Status.ERROR, "PANEL_READ_TIMEOUT", "The panel read deadline expired");
        if (cause instanceof ActionAuthorization.Denied denied)
            return failed(Status.FORBIDDEN, denied.code(), denied.getMessage());
        if (cause instanceof CapabilityDefinitions.Denied denied)
            return failed(Status.FORBIDDEN, denied.code(), denied.getReason());
        if (cause instanceof OwnerRefusal refusal)
            return failed(Status.ERROR, refusal.code(), refusal.getMessage());
        if (cause instanceof OntologyModelException failure)
            return rejected(failure.status(), failure.code(), failure.getMessage());
        if (cause instanceof ScheduleException failure) {
            var status = failure.getStatusCode().value() == 403 ? Status.FORBIDDEN : Status.ERROR;
            return failed(status, failure.code, failure.getReason());
        }
        if (cause instanceof ResponseStatusException failure) {
            int status = failure.getStatusCode().value();
            if (!query || status == 403) return rejected(status, null, failure.getReason());
            if (failure.getStatusCode().is4xxClientError())
                return failed(Status.ERROR, status == 401 ? "UNAUTHENTICATED" : null, failure.getReason());
        }
        if (query && (cause instanceof DslContractViolationException || cause instanceof IllegalArgumentException
                || cause instanceof PythonRows.InvalidResult))
            return failed(Status.ERROR, "ONTOLOGY_QUERY_FAILED", cause.getMessage());
        if (cause instanceof AgentHttpException failure)
            return query
                ? failed(failure.status() == 403 ? Status.FORBIDDEN : Status.ERROR, failure.code(), failure.getMessage())
                : rejected(failure.status(), failure.code(), failure.getMessage());
        if (cause instanceof Error fatal) throw fatal;
        log.error("The owner read failed", cause);
        return failed(Status.ERROR, "PANEL_READ_ERROR", "The owner read failed");
    }

    private static boolean postgresTimedOut(Throwable failure) {
        for (var error = failure; error != null; error = error.getCause()) {
            if (error instanceof SQLException sql && "25P04".equals(sql.getSQLState())) return true;
            if (error instanceof TransactionSystemException tx && tx.getApplicationException() != null
                    && postgresTimedOut(tx.getApplicationException())) return true;
        }
        return false;
    }

    private static ItemResult rejected(int status, String code, String reason) {
        var message = reason != null ? reason : "Owner read returned HTTP " + status;
        if (status == 401 || status == 403) return failed(Status.FORBIDDEN, code, message);
        if (status == 404) return failed(Status.EMPTY, code, message);
        return failed(Status.ERROR, code, message);
    }

    private static ItemResult changed() {
        return failed(Status.FORBIDDEN, "PANEL_ENTRY_CHANGED", "The application registration changed while preparing this read");
    }

    private static ItemResult failed(Status status, String code, String reason) {
        return new ItemResult(status, code, reason, null, null);
    }

    private static ResponseStatusException badRequest(String reason) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, reason);
    }
}
