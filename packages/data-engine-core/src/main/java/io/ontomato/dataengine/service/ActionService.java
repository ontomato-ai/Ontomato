package io.ontomato.dataengine.service;

import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;

import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import java.util.List;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;

public interface ActionService {
    /** A scheduler-owned run of the resolved Action returns the program's original result. */
    PythonExecuteResult executeScheduled(Action action, JSONObject parameters, String lang, User creator,
            UserDataPermission permission, int timeoutMinutes, java.util.UUID runId) throws Exception;

    default PythonExecuteResult execute(String id, JSONObject param, String lang, User user, UserDataPermission permission,
            int timeoutMinutes, ExecutionTarget target,
            io.ontomato.dataengine.service.authorization.AuthorizationService.ActionPath path) throws Exception {
        return execute(id, param, lang, user, permission, timeoutMinutes, target, path, null);
    }

    /**
     * Execute with the signed-in caller's platform token exposed to the Action runtime as a
     * separate secret. The token never becomes a business parameter.
     */
    PythonExecuteResult execute(String id, JSONObject param, String lang, User user, UserDataPermission permission,
            int timeoutMinutes, ExecutionTarget target,
            io.ontomato.dataengine.service.authorization.AuthorizationService.ActionPath path,
            String callerToken) throws Exception;

    /** Execute with validated uploaded files injected into the isolated runtime workspace under {@code _uploads/}. */
    default PythonExecuteResult execute(String id, JSONObject param, String lang, User user, UserDataPermission permission,
            int timeoutMinutes, ExecutionTarget target,
            io.ontomato.dataengine.service.authorization.AuthorizationService.ActionPath path,
            String callerToken, List<ActionExecutionFiles.UploadedFile> uploadedFiles) throws Exception {
        if (uploadedFiles == null || uploadedFiles.isEmpty()) {
            return execute(id, param, lang, user, permission, timeoutMinutes, target, path, callerToken);
        }
        throw new UnsupportedOperationException("execute with uploadedFiles must be implemented");
    }

    default PythonExecuteResult execute(String id, JSONObject param, String lang, User user,
            UserDataPermission permission, int timeoutMinutes, ExecutionTarget target) throws Exception {
        return execute(id, param, lang, user, permission, timeoutMinutes, target,
                new io.ontomato.dataengine.service.authorization.AuthorizationService.Standalone(), null);
    }

	
	public Action generateFromNatureLanguage(String question, String lang, String domainId, boolean persistence) throws Exception;

	/** Short business-style examples for the action creation dialog. */
	public List<String> exampleRequests(String lang, String domainId) throws Exception;

	/** Generates an action with an optional structured intent produced by the creation wizard. */
	default Action generateFromNatureLanguage(
			String question, String lang, String domainId, boolean persistence, JSONObject structuredSpec) throws Exception {
		return generateFromNatureLanguage(question, lang, domainId, persistence);
	}

	/**
	 * Saves an Action. With an explanation reference, the explanation accepted for exactly this code is reused and an
	 * invalid reference is refused; without one, the explanation is reused or produced as before.
	 */
	public Action save(Action action, String explanationRef, Owner owner, String lang) throws Exception;

	/**
	 * Inserts an Action with its stored metadata and search vector in the caller's import transaction.
	 * The caller supplies its final ID and the Function already saved in the same domain.
	 */
	Action insertDomainConfig(Action action, String brief, String vector, String lang);

	public void delete(String id, String lang, User user) throws Exception;

	String deleteRefusal(String id, String lang, SubjectContext subject);
	
	public Action queryById(String id);
	
	List<Action> listVisibleDefinitions(SubjectContext subject, String status, String className);

	public List<Action> queryList(String status, String functionId, String className, String domainId);

	List<Action> queryPublishedByIds(String domainId, List<String> ids);

	/** The number of Actions the same owner filters would list, counted without hydrating them. */
	public long count(String status, String functionId, String className, String domainId,
            java.util.function.Predicate<Action> visible);
	
	public List<Action> find(String question, String className, String domainId);

	public byte[] exportActions(String lang) throws Exception;

	public JSONObject reExplainActions(List<String> ids, boolean missingOnly, String lang) throws Exception;

	public JSONObject importActions(byte[] zipData, String lang) throws Exception;
	
	public PythonExecuteResult execute(String id, JSONObject param, String lang, User user, UserDataPermission permission, int timeoutMinutes) throws Exception;

	/**
	 * An Action's form: its fields and their text, from the values the page binds by parameter name. With the fields'
	 * {@code submitted} text it also answers the field errors, or the typed parameters {@link #execute} takes; the
	 * {@code readOnly} parameters keep their bound values.
	 */
	public JSONObject form(String id, JSONObject bound, JSONObject submitted, List<String> readOnly, String lang, User user, UserDataPermission permission, ExecutionTarget target) throws Exception;

	/** Checks an admitted definition's opening form for a button description. */
	void requireExecutionForm(Action action, JSONObject bound, List<String> readOnly, String lang,
			SubjectContext subject, CapabilityGrantLookup.Admission admission, ExecutionTarget target);

	/** The owner's form description for an Action, or a field error for an incoming draft. */
	public JSONObject definitionForm(JSONObject request, String lang, SubjectContext subject);

	/** One item of a batch publication-status change: its saved action, its refusal, or why it failed. */
	record StatusResult(String id, Action data, OwnerRefusal refusal, String error) {}

	/** Change only the status of each action, saving it as the acting owner. */
	public List<StatusResult> setStatus(String domainId, String userId, List<String> ids, String status, String lang);
	
}
