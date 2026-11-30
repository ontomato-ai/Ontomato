package io.ontomato.dataengine.service;

import static org.junit.jupiter.api.Assertions.*;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockMultipartFile;

class ActionExecutionFilesTest {

  private static Parameter param(String name, String type) {
    Parameter parameter = new Parameter();
    parameter.setName(name);
    parameter.setType(type);
    return parameter;
  }

  private static Function writeFunction(Parameter... parameters) {
    Function function = new Function();
    function.setId("fn-1");
    function.setDomainId("d1");
    function.setOperation(Function.OPERATION_WRITE);
    function.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('ok')\n")));
    function.setParameters(List.of(parameters));
    return function;
  }

  @Test
  void preparesSingleAndMultipleUploadedFilesWithMetadataAndBase64() {
    Function fn = writeFunction(
        param("doc", Parameter.TYPE_FILE),
        param("appendix", Parameter.TYPE_FILE),
        param("note", Parameter.TYPE_STRING));
    byte[] docBytes = "PDF-BYTES".getBytes(StandardCharsets.UTF_8);
    byte[] appendixBytes = new byte[]{0, 1, 2, (byte) 0xff};
    var docPart = new MockMultipartFile("file", "../../contract:2026.pdf", "application/pdf", docBytes);
    var appendixPart = new MockMultipartFile("file", "annex.bin", "", appendixBytes);

    var prepared = ActionExecutionFiles.prepare(
        fn,
        JSONObject.of("note", "urgent"),
        "{\"doc\":0,\"appendix\":1}",
        List.of(docPart, appendixPart),
        "ACTION_FILE_INVALID");

    assertEquals("urgent", prepared.params().getString("note"));
    JSONObject docMeta = prepared.params().getJSONObject("doc");
    assertEquals("_uploads/doc/contract_2026.pdf", docMeta.getString("path"));
    assertEquals("contract_2026.pdf", docMeta.getString("name"));
    assertEquals("application/pdf", docMeta.getString("mime"));
    assertEquals(docBytes.length, docMeta.getLongValue("size"));

    JSONObject appendixMeta = prepared.params().getJSONObject("appendix");
    assertEquals("_uploads/appendix/annex.bin", appendixMeta.getString("path"));
    assertEquals("application/octet-stream", appendixMeta.getString("mime"));
    assertEquals(appendixBytes.length, appendixMeta.getLongValue("size"));

    assertEquals(2, prepared.files().size());
    assertEquals("_uploads/doc/contract_2026.pdf", prepared.files().get(0).path());
    assertEquals(Base64.getEncoder().encodeToString(docBytes), prepared.files().get(0).base64Content());
    assertEquals("_uploads/appendix/annex.bin", prepared.files().get(1).path());
    assertEquals(Base64.getEncoder().encodeToString(appendixBytes), prepared.files().get(1).base64Content());
  }

  @Test
  void normalizesOptionalOmittedFileParameterToNullAndRefusesForgedValues() {
    Function fn = writeFunction(param("doc", Parameter.TYPE_FILE), param("note", Parameter.TYPE_STRING));

    var omitted = ActionExecutionFiles.prepare(
        fn, JSONObject.of("note", "no file"), null, List.of(), "ACTION_FILE_INVALID");
    assertTrue(omitted.params().containsKey("doc"));
    assertNull(omitted.params().get("doc"));
    assertTrue(omitted.files().isEmpty());

    OwnerRefusal forged = assertThrows(OwnerRefusal.class, () -> ActionExecutionFiles.prepare(
        fn,
        JSONObject.of("doc", JSONObject.of("path", "/etc/passwd", "name", "passwd")),
        null,
        List.of(),
        "ACTION_FILE_INVALID"));
    assertEquals("ACTION_FILE_INVALID", forged.code());

    OwnerRefusal directForged = assertThrows(OwnerRefusal.class, () ->
        ActionExecutionFiles.verifyNoForgedFileParams(
            fn,
            JSONObject.of("doc", JSONObject.of("path", "_uploads/doc/fake.pdf")),
            List.of(),
            "ACTION_FILE_INVALID"));
    assertEquals("ACTION_FILE_INVALID", directForged.code());
  }

  @Test
  void enforcesSingleFileCapTotalCapEmptyFilesAndFileMapIntegrity() {
    Function fn = writeFunction(
        param("f1", Parameter.TYPE_FILE),
        param("f2", Parameter.TYPE_FILE),
        param("f3", Parameter.TYPE_FILE),
        param("f4", Parameter.TYPE_FILE),
        param("f5", Parameter.TYPE_FILE),
        param("text", Parameter.TYPE_STRING));

    var empty = new MockMultipartFile("file", "empty.txt", "text/plain", new byte[0]);
    assertThrows(OwnerRefusal.class, () -> ActionExecutionFiles.prepare(
        fn, new JSONObject(), "{\"f1\":0}", List.of(empty), "ACTION_FILE_INVALID"));

    var tooBig = new MockMultipartFile("file", "huge.bin", "application/octet-stream",
        new byte[(int) ActionExecutionFiles.MAX_FILE_BYTES + 1]);
    assertThrows(OwnerRefusal.class, () -> ActionExecutionFiles.prepare(
        fn, new JSONObject(), "{\"f1\":0}", List.of(tooBig), "ACTION_FILE_INVALID"));

    byte[] nineMb = new byte[9 * 1024 * 1024];
    var parts = List.<org.springframework.web.multipart.MultipartFile>of(
        new MockMultipartFile("file", "1.bin", "application/octet-stream", nineMb),
        new MockMultipartFile("file", "2.bin", "application/octet-stream", nineMb),
        new MockMultipartFile("file", "3.bin", "application/octet-stream", nineMb),
        new MockMultipartFile("file", "4.bin", "application/octet-stream", nineMb),
        new MockMultipartFile("file", "5.bin", "application/octet-stream", nineMb));
    OwnerRefusal totalExceeded = assertThrows(OwnerRefusal.class, () -> ActionExecutionFiles.prepare(
        fn, new JSONObject(), "{\"f1\":0,\"f2\":1,\"f3\":2,\"f4\":3,\"f5\":4}", parts, "ACTION_FILE_INVALID"));
    assertTrue(totalExceeded.getMessage().contains("40MB"), totalExceeded.getMessage());

    var ok = new MockMultipartFile("file", "ok.txt", "text/plain", "hi".getBytes(StandardCharsets.UTF_8));
    // Non-TYPE_FILE parameter refused
    assertThrows(OwnerRefusal.class, () -> ActionExecutionFiles.prepare(
        fn, new JSONObject(), "{\"text\":0}", List.of(ok), "ACTION_FILE_INVALID"));
    // Missing fileMap when file uploaded
    assertThrows(OwnerRefusal.class, () -> ActionExecutionFiles.prepare(
        fn, new JSONObject(), null, List.of(ok), "ACTION_FILE_INVALID"));
    // Duplicate index refused
    assertThrows(OwnerRefusal.class, () -> ActionExecutionFiles.prepare(
        fn, new JSONObject(), "{\"f1\":0,\"f2\":0}", List.of(ok), "ACTION_FILE_INVALID"));
  }

  @Test
  void sanitizesFilenamesAgainstTraversalControlCharsAndExtremeLength() {
    assertEquals("upload.bin", ActionExecutionFiles.sanitizeFilename("   "));
    assertEquals("upload.bin", ActionExecutionFiles.sanitizeFilename(".."));
    assertEquals("report.pdf", ActionExecutionFiles.sanitizeFilename("C:\\Users\\alice\\report.pdf"));
    assertEquals("a_b.txt", ActionExecutionFiles.sanitizeFilename("a\nb.txt"));
    String longName = "a".repeat(250) + ".docx";
    String sanitized = ActionExecutionFiles.sanitizeFilename(longName);
    assertTrue(sanitized.length() <= 180);
    assertTrue(sanitized.endsWith(".docx"));
  }

  @Test
  void readFunctionsAndMetricViewsRejectFileParametersWhileWriteFunctionsAllowThem() {
    var fileParam = param("doc", Parameter.TYPE_FILE);
    var readFn = new Function();
    readFn.setOperation(Function.OPERATION_READ);
    readFn.setParameters(List.of(fileParam));

    var readError = assertThrows(IllegalArgumentException.class,
        () -> MetricViewBindings.validateValues(readFn, JSONObject.of("doc", null)));
    assertTrue(readError.getMessage().contains("TYPE_FILE"), readError.getMessage());

    var langService = org.mockito.Mockito.mock(LangService.class);
    org.mockito.Mockito.when(langService.get(org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.anyString()))
        .thenAnswer(inv -> inv.getArgument(1));

    var readValues = FunctionForm.defaultValues();
    readValues.put("operation", Function.OPERATION_READ);
    var readForm = FunctionForm.describe(readValues, List.of(), false, null, null, "en", langService);
    assertFalse(readForm.toJSONString().contains(Parameter.TYPE_FILE));

    var writeValues = FunctionForm.defaultValues();
    writeValues.put("operation", Function.OPERATION_WRITE);
    var writeForm = FunctionForm.describe(writeValues, List.of(), false, null, null, "en", langService);
    assertTrue(writeForm.toJSONString().contains(Parameter.TYPE_FILE));
  }
}
