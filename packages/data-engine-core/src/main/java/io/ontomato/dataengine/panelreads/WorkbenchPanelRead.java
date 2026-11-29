package io.ontomato.dataengine.panelreads;

import com.alibaba.fastjson2.JSONObject;
import com.fasterxml.jackson.annotation.JsonInclude;
import io.ontomato.dataengine.service.ExecutionTarget;
import io.ontomato.dataengine.service.QueryAccessService.Access;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.function.Supplier;
import org.springframework.context.i18n.LocaleContextHolder;

/** An owner's existing read, registered as a Spring bean under the projection's type and read name. */
public record WorkbenchPanelRead(String type, String name, Handler handler, boolean requiresLiveData,
                                 AdmissionHandler appendAdmission, AppendHandler appendHandler) implements WorkbenchReadRegistration {
    public WorkbenchPanelRead(String type, String name, Handler handler) {
        this(type, name, handler, false);
    }

    public WorkbenchPanelRead(String type, String name, Handler handler, boolean requiresLiveData) {
        this(type, name, handler, requiresLiveData, null, null);
    }

    public static WorkbenchPanelRead append(String type, String name, AdmissionHandler admission, AppendHandler append) {
        return new WorkbenchPanelRead(type, name, null, false, admission, append);
    }

    public static WorkbenchPanelRead liveData(String type, String name, Handler handler) {
        return new WorkbenchPanelRead(type, name, handler, true);
    }

    public static WorkbenchPanelRead callerScopedLiveData(String type, String name, CallerScopedHandler handler) {
        return liveData(type, name, handler);
    }

    public static WorkbenchPanelRead callerScopedMetadata(String type, String name, CallerScopedHandler handler) {
        return new WorkbenchPanelRead(type, name, handler);
    }

    public enum QueryExecution { METADATA, REQUEST_THREAD }

    public record Query(String type, String name, QueryExecution execution, boolean acceptsCallerScope, QueryHandler handler)
            implements WorkbenchReadRegistration {
        public Query(String type, String name, QueryExecution execution, QueryHandler handler) {
            this(type, name, execution, false, handler);
        }

        public static Query callerScoped(String type, String name, QueryExecution execution, QueryHandler handler) {
            return new Query(type, name, execution, true, handler);
        }
    }

    public static WorkbenchPanelRead form(String type, boolean draft, FormReader reader) {
        return new WorkbenchPanelRead(type, draft ? "createForm" : "form", (subject, parameters) -> {
            var target = draft ? JSONObject.of("kind", "draft")
                : JSONObject.of("kind", "object", "objectType", type, "primaryKey", parameters.get("primaryKey"));
            var request = JSONObject.of("target", target, "values", parameters.get("values"),
                "changedField", parameters.get("changedField"));
            return reader.read(request, LocaleContextHolder.getLocale().toLanguageTag(), subject);
        });
    }

    /** A read value and the row-operation conclusions answered beside it, never inside the owner's payload shape. */
    public record RowOperationsResult(
            Object payload,
            Map<String, Map<String, Map<String, RowOperationAvailability>>> rowOperations) {}

    /** The owner may request another value read by time, by changed object type, or both. */
    public record ValueResult(Object payload, Integer rereadAfterMs, List<String> sourceObjectTypes) {}

    /** One operation's conclusion for one object primary key. */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record RowOperationAvailability(boolean available, Unavailable unavailable) {
        public static RowOperationAvailability allowed() {
            return new RowOperationAvailability(true, null);
        }

        public static RowOperationAvailability unavailable(String reason) {
            return new RowOperationAvailability(false, new Unavailable(reason));
        }

        public record Unavailable(String reason) {}
    }

    @FunctionalInterface
    public interface FormReader {
        JSONObject read(JSONObject request, String language, SubjectContext subject);
    }

    @FunctionalInterface
    public interface Handler {
        /** Uses the given subject, not servlet state. Null denotes an empty read. */
        Object read(SubjectContext subject, Map<String, Object> parameters);
    }

    /** Owner admission shared by admission-only checks and every append batch. */
    @FunctionalInterface
    public interface AdmissionHandler {
        void admit(SubjectContext subject, Map<String, Object> parameters);
    }

    /** One ordered append batch. `next` is the connection's scan position; `position` is consumable with non-empty items. */
    public record AppendBatch(List<Object> items, Object next, Object position, Boolean gap, Long readAfterMs) {}

    @FunctionalInterface
    public interface AppendHandler {
        AppendBatch append(SubjectContext subject, Map<String, Object> parameters, Object position);
    }

    /** A handler that also answers the requested row operations when its read returns rows. */
    @FunctionalInterface
    public interface RowOperationsHandler extends Handler {
        Object read(SubjectContext subject, Map<String, Object> parameters, List<String> rowOperations);

        @Override
        default Object read(SubjectContext subject, Map<String, Object> parameters) {
            return read(subject, parameters, List.of());
        }
    }

    @FunctionalInterface
    public interface CallerScopedHandler extends Handler {
        /** The owner must apply the recovered caller target before reading its facts. */
        Object read(SubjectContext subject, Map<String, Object> parameters, ExecutionTarget target);

        @Override
        default Object read(SubjectContext subject, Map<String, Object> parameters) {
            return read(subject, parameters, ExecutionTarget.LIVE);
        }
    }

    /** A caller-scoped handler that also answers row operations. */
    @FunctionalInterface
    public interface CallerScopedRowOperationsHandler extends RowOperationsHandler, CallerScopedHandler {
        Object read(SubjectContext subject, Map<String, Object> parameters, List<String> rowOperations, ExecutionTarget target);

        @Override
        default Object read(SubjectContext subject, Map<String, Object> parameters) {
            return read(subject, parameters, List.of(), ExecutionTarget.LIVE);
        }

        @Override
        default Object read(SubjectContext subject, Map<String, Object> parameters, List<String> rowOperations) {
            return read(subject, parameters, rowOperations, ExecutionTarget.LIVE);
        }

        @Override
        default Object read(SubjectContext subject, Map<String, Object> parameters, ExecutionTarget target) {
            return read(subject, parameters, List.of(), target);
        }
    }

    @FunctionalInterface
    public interface QueryHandler {
        /** Uses the query access captured on the originating request thread after placement USE. */
        Object read(Access access, Map<String, Object> parameters, String language) throws Exception;
    }
}

sealed interface WorkbenchReadRegistration permits WorkbenchPanelRead, WorkbenchPanelRead.Query, PreparedMetadataRead {
    String type();
    String name();
}

/** Prepares on the admitted request thread; the returned work reads its facts on a worker. */
non-sealed interface PreparedMetadataRead extends WorkbenchReadRegistration {
    boolean acceptsCallerScope();
    Supplier<Object> prepare(SubjectContext subject, Map<String, Object> parameters,
                             long deadlineNanos, Callable<Access> captureQueryAccess);
}
