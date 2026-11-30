package io.ontomato.dataengine.service.impl;

import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.service.FunctionCodeExplanationService;
import io.ontomato.dataengine.service.FunctionDefinitionWriter;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.QueryAccessService.GrantUser;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import io.ontomato.dataengine.service.agent.OntologyGenerationService;
import java.util.Objects;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

@Slf4j
@Service
class FunctionDraftExplanation {
  private final FunctionDao functions;
  private final OntologyGenerationService generations;
  private final TransactionTemplate transaction;
  @Autowired(required = false) private FunctionCodeExplanationService explanations;

  FunctionDraftExplanation(FunctionDao functions, OntologyGenerationService generations,
      PlatformTransactionManager transactionManager) {
    this.functions = functions;
    this.generations = generations;
    this.transaction = new TransactionTemplate(transactionManager);
  }

  void schedule(Function draft, Owner owner, String lang) {
    if (explanations == null || draft == null || draft.getId() == null || draft.isPublished()
        || FunctionCodeExplanationValidator.ready(draft)
        || FunctionPackage.isPureDsl(draft.getFiles(), draft.getParameters())) return;
    String expectedHash = FunctionPackage.hash(draft.getFiles());
    if (TransactionSynchronizationManager.isSynchronizationActive()) {
      TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override
        public void afterCommit() {
          start(draft, expectedHash, owner, lang);
        }
      });
    } else {
      start(draft, expectedHash, owner, lang);
    }
  }

  private void start(Function draft, String expectedHash, Owner owner, String lang) {
    try {
      var context = generations.captureContext(owner, lang);
      String sourceRun = context != null && (context.token() != null || context.apiKey() != null)
          ? null : OntologyGenerationService.sourceRun();
      Thread.startVirtualThread(() -> {
        try {
          OntologyGenerationService.Work<Void> explain = () -> {
            var explained = explanations.explainFunction(draft, lang);
            transaction.executeWithoutResult(status -> write(draft, expectedHash, owner, explained));
            return null;
          };
          OntologyGenerationService.Work<Void> run = sourceRun == null
              ? explain : () -> OntologyGenerationService.asSourceRun(sourceRun, explain);
          if (context == null) OntologyGenerationService.asOwner(new GrantUser(owner.userId(), owner.domainId()), run);
          else OntologyGenerationService.asContext(context, run);
        } catch (Exception error) {
          log.warn("Could not explain draft function {}", draft.getId(), error);
        }
      });
    } catch (RuntimeException error) {
      log.warn("Could not schedule explanation of draft function {}", draft.getId(), error);
    }
  }

  private void write(Function draft, String expectedHash, Owner owner,
      FunctionCodeExplanationService.ExplainedFunction explained) {
    String id = draft.getId();
    String domain = owner.domainId();
    functions.lock(id);
    Function current = functions.queryById(id);
    if (current == null || !domain.equals(current.getDomainId()) || current.isPublished()
        || !expectedHash.equals(FunctionPackage.hash(current.getFiles()))
        || !expectedHash.equals(explained.codeHash())
        || !Objects.equals(draft.getParameters(), current.getParameters())
        || FunctionCodeExplanationValidator.ready(current)) return;

    var graph = explained.sourceAnalysis();
    if (Function.OPERATION_READ.equals(current.getOperation())) {
      var returns = current.getReturnDef();
      if (returns != null) FunctionPackage.applyLabels(graph, returns.getColumnLabels());
      FunctionDefinitionWriter.applyReadSourceAnalysis(current, graph);
    }
    var returns = current.getReturnDef();
    functions.updateExplanation(id, domain, explained.codeSegments(), explained.businessMeaning(), returns,
        FunctionDao.buildClassNamesStr(current.getParameters(), returns),
        explained.codeHash(), explained.explanationVersion());
  }
}
