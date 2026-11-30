package io.ontomato.dataengine.controller;

import io.ontomato.dataengine.service.OwnerRefusal;
import java.util.Map;
import org.springframework.core.annotation.Order;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.server.ResponseStatusException;

@RestControllerAdvice(assignableTypes = OntologyQueryController.class)
@Order(-100)
public class OntologyQueryErrors {
  @ExceptionHandler(Exception.class)
  public ResponseEntity<?> failure(Exception error) {
    if (error instanceof OwnerRefusal refusal) {
      String code =
          refusal.code() == null || refusal.code().isBlank()
              ? "ONTOLOGY_QUERY_FAILED"
              : refusal.code();
      String message = refusal.getMessage();
      return ResponseEntity.status(422)
          .body(
              Map.of(
                  "error",
                  Map.of(
                      "code",
                      code,
                      "message",
                      message == null ? refusal.getClass().getSimpleName() : message)));
    }
    int status =
        error instanceof ResponseStatusException e
            ? e.getStatusCode().value()
            : error instanceof IllegalArgumentException
                || error instanceof io.ontomato.dataengine.dataAdapter.DslContractViolationException ? 400 : 500;
    String message =
        error instanceof ResponseStatusException e ? e.getReason() : error.getMessage();
    return ResponseEntity.status(status)
        .body(
            Map.of(
                "error",
                Map.of(
                    "code",
                    "ONTOLOGY_QUERY_FAILED",
                    "message",
                    message == null ? error.getClass().getSimpleName() : message)));
  }
}
