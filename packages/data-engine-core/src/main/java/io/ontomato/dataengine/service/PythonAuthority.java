package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSONObject;
import java.util.List;

/** Created by trusted Java callers, never deserialized from a model or HTTP body. */
@lombok.EqualsAndHashCode
@lombok.ToString
public final class PythonAuthority {
  private final String domainId;
  private final String userId;
  private final String purpose;
  private final String sandboxId;
  private final List<String> classNames;
  private final String executionId;
  private final ParentGrant parentGrant;
  private final JSONObject identity;
  private final ExecutionTarget target;
  private final String executionUserId;
  private final String initiatorUserId;
  private final ActionRuntimeGrant action;
  private final String callerToken;

  public String domainId() { return domainId; }
  public String userId() { return userId; }
  public String purpose() { return purpose; }
  public String sandboxId() { return sandboxId; }
  public List<String> classNames() { return classNames; }
  public String executionId() { return executionId; }
  public ParentGrant parentGrant() { return parentGrant; }
  public JSONObject identity() { return identity; }
  public ExecutionTarget target() { return target; }
  public String executionUserId() { return executionUserId; }
  public String initiatorUserId() { return initiatorUserId; }
  public ActionRuntimeGrant action() { return action; }
  public String callerToken() { return callerToken; }

  PythonAuthority(String domainId, String userId, String purpose, String sandboxId, List<String> classNames,
      String executionId, ParentGrant parentGrant, JSONObject identity, ExecutionTarget target) {
    this(domainId,userId,purpose,sandboxId,classNames,executionId,parentGrant,identity,target,null,null,null,null);
  }
  public PythonAuthority withExecution(String executor, String initiator) {
    return new PythonAuthority(domainId,userId,purpose,sandboxId,classNames,executionId,parentGrant,identity,target,executor,initiator,action,callerToken);
  }
  public record ParentGrant(String token, String runId, long expiresAt) {}

  /**
   * The identity the runtime is handed as its own copy of this authority.
   *
   * <p>Carried on the authority rather than passed as a parameter because it is what the server
   * established about the caller, and every derived authority below must keep it: a copy that dropped
   * it would silently run with no identity at all.</p>
   */
  PythonAuthority(String domainId, String userId, String purpose, String sandboxId,
      List<String> classNames, String executionId, ParentGrant parentGrant, JSONObject identity,
      ExecutionTarget target, String executionUserId, String initiatorUserId, ActionRuntimeGrant action,
      String callerToken) {
    this.domainId = domainId;
    this.userId = userId;
    this.purpose = purpose;
    this.sandboxId = sandboxId;
    this.classNames = classNames;
    this.executionId = executionId;
    this.parentGrant = parentGrant;
    this.identity = identity == null ? null : new JSONObject(identity);
    this.target = target;
    this.executionUserId = executionUserId;
    this.initiatorUserId = initiatorUserId;
    this.action = action;
    this.callerToken = callerToken;
  }

  /** An authority for a run whose identity the server did not establish. */
  PythonAuthority(String domainId, String userId, String purpose, String sandboxId,
      List<String> classNames, String executionId, ParentGrant parentGrant) {
    this(domainId, userId, purpose, sandboxId, classNames, executionId, parentGrant, null, ExecutionTarget.LIVE);
  }

  /**
   * The identity snapshot for a run, as JSON, or null when there is none to give.
   *
   * <p>Kept out of {@code parameters.json} on purpose: parameters are the caller's values and may say
   * anything, while this file is written by the runtime host and cannot be overridden by an input file.
   * Authorization never reads it — the token decides that — so a program using it is making a business
   * decision, not granting itself anything.</p>
   */
  public PythonAuthority withIdentity(JSONObject snapshot) {
    return new PythonAuthority(domainId, userId, purpose, sandboxId, classNames, executionId,
        parentGrant, snapshot, target, executionUserId, initiatorUserId, action, callerToken);
  }

  public PythonAuthority withTarget(ExecutionTarget value) {
    if(!classNames.isEmpty())value.requireClasses(classNames);
    return new PythonAuthority(domainId, userId, purpose, value.testing() ? value.sandboxId() : sandboxId,
        classNames.isEmpty() ? value.classNames() : classNames, executionId,
        parentGrant, identity, value, value.initiatorUserId()!=null?value.executionUserId():executionUserId,
        value.initiatorUserId()!=null?value.initiatorUserId():initiatorUserId, action, callerToken);
  }

  /** The execution target remains active while the author's writes go to the run's own sandbox. */
  public PythonAuthority withAuthorSandbox(String sandbox) {
    return new PythonAuthority(domainId, userId, purpose, sandbox, classNames, executionId,
        parentGrant, identity, target, executionUserId, initiatorUserId, action, callerToken);
  }

  public PythonAuthority forExecution(String id) {
    return new PythonAuthority(domainId, userId, purpose, sandboxId, classNames, id, parentGrant,
        identity, target, executionUserId, initiatorUserId, action, callerToken);
  }
  public PythonAuthority withParent(ParentGrant grant) {
    return new PythonAuthority(domainId, userId, purpose, sandboxId, classNames, executionId, grant,
        identity, target, executionUserId, initiatorUserId, action, callerToken);
  }
  public PythonAuthority withClasses(List<String> classes) {
    return new PythonAuthority(domainId, userId, purpose, sandboxId,
        classes == null ? List.of() : List.copyOf(classes), executionId, parentGrant, identity, target,
        executionUserId, initiatorUserId, action, callerToken);
  }
  public PythonAuthority withAction(ActionRuntimeGrant grant) {
    return new PythonAuthority(domainId, userId, purpose, sandboxId, classNames, executionId,
        parentGrant, identity, target, executionUserId, initiatorUserId, grant, callerToken);
  }
  public PythonAuthority withCallerToken(String token) {
    return new PythonAuthority(domainId, userId, purpose, sandboxId, classNames, executionId,
        parentGrant, identity, target, executionUserId, initiatorUserId, action,
        token == null || token.isBlank() ? null : token);
  }

  static PythonAuthority read(String user, String domain) {
    return new PythonAuthority(domain, user, "user-read", null, List.of(), null, null);
  }
  public static PythonAuthority exploration(String user, String domain) {
    return new PythonAuthority(domain, user, "retrieval-exploration", null, List.of(), null, null);
  }
  public static PythonAuthority write(String user, String domain, String sandbox) {
    return new PythonAuthority(domain, user, "sandbox-write", sandbox, List.of(), null, null);
  }
  public static PythonAuthority calculation(String domain) {
    return new PythonAuthority(domain, "ontology-service", null, null, List.of(), null, null);
  }
}
