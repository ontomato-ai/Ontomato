package io.ontomato.dataengine.service.agent;

import static org.junit.jupiter.api.Assertions.*;

import java.util.List;
import java.util.Map;
import com.alibaba.fastjson2.*;
import io.ontomato.dataengine.bean.abcHarness.ABCHarnessProgram;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.service.LangService;
import static org.mockito.Mockito.*;
import static org.mockito.ArgumentMatchers.*;
import org.junit.jupiter.api.Test;

/** The checker compares against the user's own words, not the rewritten retrieval question. */
class OntologyGenerationPromptsTest {
  @Test
  void describerReceivesAllBlindFiles() throws Exception {
    JSONObject bundle;
    try (var in = getClass().getResourceAsStream("/ontology-contracts/examples/query-packages.json")) {
      bundle = JSON.parseObject(in.readAllBytes()).getJSONObject("pythonAggregate");
    }
    bundle.getJSONObject("manifest").getJSONArray("modules").add("helper.py");
    bundle.getJSONArray("files").add(JSONObject.of("path", "helper.py", "content", "# AUTHOR_HINT\nhelper_value = 7\n"));
    var dslFile = bundle.getJSONArray("files").getJSONObject(0);
    var dsl = JSON.parseObject(dslFile.getString("content")); dsl.put("problem", "AUTHOR_HINT");
    dslFile.put("content", dsl.toJSONString());
    var program = new ABCHarnessProgram(); program.setQueryPackage(bundle); program.setQuestion("USER_WORDS");
    program.setParameterValues(JSONObject.of("threshold", 25));
    var lang = mock(LangService.class); when(lang.get(anyString(), anyString())).thenReturn("English");
    Map<String, Object> rule = Map.of("datasetdesc", "Dataset", "classDef", List.of(), "relationship_rule", Map.of());
    String blind = OntologyGenerationPrompts.getABCProgramDescriberUserMessage(program, "en", lang, List.of(), rule);
    assertTrue(blind.contains("helper.py")); assertTrue(blind.contains("helper_value = 7"));
    assertTrue(blind.contains("queries/employees.json")); assertTrue(blind.contains("calculate.py"));
    assertFalse(blind.contains("AUTHOR_HINT")); assertFalse(blind.contains("USER_WORDS"));
  }

  @Test
  void explainerReceivesTheOperationAndActualFileAndSchemaMetadata() {
    var lang = mock(LangService.class);
    when(lang.get("en", "lang")).thenReturn("English");
    String prompt = OntologyGenerationPrompts.functionCodeExplainer(Function.OPERATION_READ,
        List.of(new FunctionFile("helpers/rates.py", "x = 1\ny = 2\nz = 3\n")), List.of(),
        Map.of("classDef", List.of(Map.of("className", "Invoice", "attrs", List.of(Map.of("name", "total"))))),
        "en", lang);
    assertTrue(prompt.contains(Function.OPERATION_READ));
    assertTrue(prompt.contains("helpers/rates.py"));
    assertTrue(prompt.contains("\"lines\":3"));
    assertTrue(prompt.contains("Invoice"));
    assertTrue(prompt.contains("total"));
    assertFalse(prompt.contains("{{"));
  }

  @Test
  void usesUserQuotesAndConfirmedDecisionsInsteadOfTheRewrittenQuestion() {
    String question =
        OntologyGenerationPrompts.userQuestion(
            "How many active employees?",
            List.of("How many staff do we have?", "Only active ones, aged 20 to 30."),
            List.of("Active means currently employed."));

    assertTrue(question.contains("How many staff do we have?"));
    assertTrue(question.contains("Only active ones, aged 20 to 30."));
    assertTrue(question.contains("Active means currently employed."));
    assertFalse(question.contains("How many active employees?"));
  }

  @Test
  void fallsBackToTheRetrievalQuestionWhenThereAreNoQuotes() {
    String question =
        OntologyGenerationPrompts.userQuestion(
            "How many active employees?", List.of(), List.of("Active means currently employed."));

    assertTrue(question.contains("How many active employees?"));
    assertTrue(question.contains("Active means currently employed."));
  }

  @Test
  void blankQuotesAlsoFallBackToTheRetrievalQuestion() {
    String question =
        OntologyGenerationPrompts.userQuestion(
            "How many active employees?", List.of("  "), null);

    assertEquals("How many active employees?", question);
  }
}
