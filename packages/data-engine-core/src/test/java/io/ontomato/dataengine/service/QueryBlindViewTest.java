package io.ontomato.dataengine.service;

import static org.junit.jupiter.api.Assertions.*;
import com.alibaba.fastjson2.*;
import io.ontomato.dataengine.bean.abcHarness.ABCHarnessProgram;
import io.ontomato.dataengine.bean.function.FunctionFile;
import java.util.List;
import org.junit.jupiter.api.Test;

/** Blind projection changes only the review input; candidates keep the exact frozen sources. */
class QueryBlindViewTest {
  private List<FunctionFile> files() {
    var dsl = JSONObject.of("problem", "AUTHOR_HINT",
        "answer", JSONObject.of("steps", JSONArray.of(JSONObject.of("graph", JSONObject.of("patterns", new JSONArray())))));
    return FunctionPackage.normalize(List.of(
        new FunctionFile("queries/employees.json", dsl.toJSONString()),
        new FunctionFile("main.py",
            "# AUTHOR_HINT\nfrom helper import compute\nage_20_30_active_cnt = compute()  # AUTHOR_HINT\nprint(age_20_30_active_cnt)\n"),
        new FunctionFile("helper.py",
            "def compute():\n    \"\"\"AUTHOR_HINT\"\"\"\n    return {'stable_output': '在职 # literal'} # AUTHOR_HINT\n")));
  }

  @Test
  void blindViewContainsEveryDeclaredFileAndKeepsIdentifiersAndBusinessLiterals() {
    var original = files();
    var program = new ABCHarnessProgram();
    program.setQuestion("USER_WORDS");
    program.setFiles(original);
    program.setParameterValues(JSONObject.of("threshold", 25));
    program.setSourceAnalysis(JSONObject.of("title", "AUTHOR_HINT"));
    var view = QueryBlindView.of(program);
    String text = view.toJSONString();
    assertFalse(text.contains("AUTHOR_HINT"));
    assertFalse(text.contains("USER_WORDS"));
    assertTrue(text.contains("age_20_30_active_cnt"));
    assertTrue(text.contains("stable_output"));
    assertTrue(text.contains("在职 # literal"));
    assertEquals(3, view.getJSONArray("files").size());
    assertEquals(25, view.getJSONObject("parameters").getIntValue("threshold"));
    assertTrue(QuerySourceSnapshot.input(program).toJSONString().contains("AUTHOR_HINT"));
    assertEquals(original, program.getFiles());
  }

  @Test
  void pythonRulesPreserveStringsAndRemoveCommentsWithoutAnAcceptabilityDecision() {
    String source = "# author note\n\"\"\"module explanation\"\"\"\n"
        + "u'prefixed explanation'\n"
        + "name = '# keep' # remove me\n"
        + "text = \"\"\"value\n# still a literal\"\"\"\n"
        + "values = [\n  'key # retained',\n]\n"
        + "def f():\n    'function explanation'\n    return \"escaped \\\" # retained\" # remove me\n";
    String projected = QueryBlindView.python(source);
    assertFalse(projected.contains("author note"));
    assertFalse(projected.contains("module explanation"));
    assertFalse(projected.contains("prefixed explanation"));
    assertFalse(projected.contains("function explanation"));
    assertFalse(projected.contains("remove me"));
    assertTrue(projected.contains("'# keep'"));
    assertTrue(projected.contains("# still a literal"));
    assertTrue(projected.contains("'key # retained'"));
    assertTrue(projected.contains("# retained"));
    assertDoesNotThrow(() -> QueryBlindView.python("value = 'unfinished # literal"));
  }

  @Test
  void historicalSourcesAreAdaptedAtReadTimeToUnifiedFiles() {
    var dsl = JSONObject.of("problem", "AUTHOR_HINT",
        "answer", JSONObject.of("steps", JSONArray.of(JSONObject.of("graph", JSONObject.of("patterns", new JSONArray())))));
    var dataset = JSONObject.of("schema", "workbench.dataset.v1", "question", "USER_WORDS",
        "recipe", JSONObject.of("kind", "dsl", "dsl", dsl));
    var normalized = QuerySourceSnapshot.fromDataset(dataset).to(ABCHarnessProgram.class);
    assertTrue(FunctionPackage.isPureDsl(normalized.getFiles(), List.of()));
    assertFalse(QueryBlindView.of(normalized).toJSONString().contains("AUTHOR_HINT"));
    var oldRecipe = JSONObject.of("kind", "metric", "executedCode", "# old\nprint('old source')\n", "parameters", JSONObject.of("limit", 4));
    dataset.put("recipe", oldRecipe);
    normalized = QuerySourceSnapshot.fromDataset(dataset).to(ABCHarnessProgram.class);
    assertEquals(oldRecipe.getString("executedCode"), FunctionPackage.entryContent(normalized.getFiles()));
    assertEquals(4, normalized.getParameterValues().getIntValue("limit"));
    dataset.put("schema", "workbench.dataset.v2");
    assertThrows(IllegalArgumentException.class, () -> QuerySourceSnapshot.fromDataset(dataset));
  }
}
