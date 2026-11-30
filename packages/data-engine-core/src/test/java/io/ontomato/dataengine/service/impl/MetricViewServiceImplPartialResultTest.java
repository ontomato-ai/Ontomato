package io.ontomato.dataengine.service.impl;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;

import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.bean.metricView.MetricViewContent;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.OntologyQueryService;
import io.ontomato.dataengine.service.SubjectAttributeLookup;
import io.ontomato.dataengine.service.SubjectValueResolver;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;

/** A MetricView card built from a partial execution says so in its text. */
class MetricViewServiceImplPartialResultTest {

	private final MetricViewServiceImpl service = new MetricViewServiceImpl();
	private final OntologyQueryService ontology = mock(OntologyQueryService.class);
	private final User user = mock(User.class);

	@BeforeEach
	void setUp() {
    ReflectionTestUtils.setField(service, "definitions", io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport.allowedDefinitions("domain-a", "user-1"));
		ReflectionTestUtils.setField(service, "ontologyQueryService", ontology);
		// Direct construction skips Spring, so the resolver is wired by hand; literal values need no lookup.
		ReflectionTestUtils.setField(service, "subjectValues",
				new SubjectValueResolver(mock(SubjectAttributeLookup.class)));
		when(user.getId()).thenReturn("user-1");
		when(user.getDomainId()).thenReturn("domain");
	}

	@Test
	void partialExecutionSaysSoOnTheCard() throws Exception {
		assertTrue(runCard(true).getMd().contains("partial hint"));
	}

	@Test
	void completeExecutionLeavesTheCardUnmarked() throws Exception {
		assertFalse(runCard(false).getMd().contains("partial hint"));
	}

	private MetricViewContent runCard(boolean partial) throws Exception {
		Function function = new Function();
		function.setName("Order total");
        function.setOperation(Function.OPERATION_READ);
		function.setParameters(new ArrayList<>());
        function.setFiles(FunctionPackage.fromDsl("""
            {"answer":{"steps":[{"graph":{"patterns":[]},
              "output":{"to_user":true,"fields":[{"expr":"5","as":"total"}]}}]}}
            """));
		MetricView metricView = new MetricView();
		metricView.setName("Order total");
		metricView.setFunction(function);
        var datum = JSONObject.of("answer", JSONArray.of(JSONObject.of("total", 5)));
        if (partial) {
            datum.putAll(JSONObject.of("truncated", true, "rowLimit", 100000, "truncationHint", "partial hint"));
        }
        when(ontology.rule(any())).thenReturn(Map.of("classDef", List.of()));
        when(ontology.execute(any(), any())).thenReturn(JSONObject.of("data", JSONArray.of(datum)));
        return service.test(metricView, "en", user, new UserDataPermission(), 1);
	}
}
