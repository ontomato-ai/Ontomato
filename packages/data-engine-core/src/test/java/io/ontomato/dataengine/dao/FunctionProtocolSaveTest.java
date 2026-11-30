package io.ontomato.dataengine.dao;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.ProgramExecutionException;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

class FunctionProtocolSaveTest {
  @Test
  void externalFunctionFieldsAreNotCoercedBeforeAdmission() {
    for (var input : List.of(
        JSONObject.of("code", "# ontomato-python:2\nprint(1)"),
        JSONObject.of("queryPackage", JSONObject.of()),
        JSONObject.of("files", "[]"),
        JSONObject.of("parameters", "[]"),
        JSONObject.of("parameters", JSONArray.of(JSONObject.of("name", 42))))) {
      var error = assertThrows(IllegalArgumentException.class, () -> Function.fromInput(input));
      assertTrue(error.getMessage().startsWith("Function."));
    }
  }

  @Test
  void savesOnlyExecutablePythonOrPureDslFileBundles() {
    var dao = new FunctionDao();
    var jdbc = mock(JdbcTemplate.class);
    ReflectionTestUtils.setField(dao, "jdbcTemplate", jdbc);
    var function = new Function();
    for (String operation : new String[] {Function.OPERATION_WRITE, Function.OPERATION_READ}) {
      function.setOperation(operation);
      function.setFiles(List.of(new FunctionFile("main.py", "print('legacy')")));
      var error = assertThrows(ProgramExecutionException.class, () -> dao.save(function, "zh"));
      assertEquals(ProgramExecutionException.Reason.RETIRED_PROTOCOL, error.reason());
      assertEquals(error.reason().message("zh"), error.getMessage());
    }
    verifyNoInteractions(jdbc);
    when(jdbc.update(anyString(), any(Object[].class))).thenReturn(1);
    function.setOperation(Function.OPERATION_WRITE);
    function.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('current')")));
    assertSame(function, dao.save(function, "en"));
    function.setOperation(Function.OPERATION_READ);
    function.setFiles(FunctionPackage.fromDsl("{\"answer\":{\"steps\":[{\"graph\":{\"patterns\":[]},\"output\":{\"fields\":[]}}]}}"));
    assertSame(function, dao.save(function, "en"));
  }
}
