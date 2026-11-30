package io.ontomato.dataengine.controller;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.VectorResource;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.dao.JSONRuleDao;
import io.ontomato.dataengine.dao.VectorResourceDao;
import io.ontomato.dataengine.dataAdapter.DataAdapter;
import io.ontomato.dataengine.dataAdapter.DataAdapterRegistry;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.DataSandboxService;
import io.ontomato.dataengine.service.QueryGrantService;
import io.ontomato.dataengine.service.VectorResourceService;
import io.ontomato.dataengine.service.WriteFunctionOperationService;
import io.ontomato.dataengine.service.impl.WriteFunctionOperationServiceImpl;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;
import org.springframework.web.server.ResponseStatusException;

class VectorResourceUploadBoundaryTest {

	private static final JSONObject LIVE_GRANT = JSONObject.of(
			"domainId", "d1", "purpose", "action-execution", "classNames", List.of("/Doc"));
	private static final JSONObject SANDBOX_GRANT = JSONObject.of(
			"domainId", "d1", "purpose", "action-execution",
			"executionKind", "action-trial", "contextId", "sb-1", "sandboxId", "sb-1",
			"classNames", List.of("/Doc"));

	@AfterEach
	void cleanup() {
		RequestContextHolder.resetRequestAttributes();
	}

	@Test
	void multipartUploadPreservesOriginalFileNameInLiveAndSandboxPaths() throws Exception {
		var controller = new VectorResourceController();
		var vectors = mock(VectorResourceService.class);
		var writes = mock(WriteFunctionOperationService.class);
		ReflectionTestUtils.setField(controller, "vectorResourceService", vectors);
		ReflectionTestUtils.setField(controller, "writes", writes);

		var multipart = new MockMultipartFile("file", "folder/Annual Report.pdf", "application/pdf", "pdf-bytes".getBytes(StandardCharsets.UTF_8));
		when(vectors.saveAndAttach(any(), any(), eq("pdf"), eq("d1"))).thenAnswer(inv -> inv.getArgument(0));
		when(writes.appendVectorAndReturn(eq("/Doc"), eq("files"), eq("doc-1"), eq("summary"), any(), eq("pdf"),
				eq("Annual Report.pdf"), eq("sb-1"), eq("d1"))).thenAnswer(inv -> {
			VectorResource saved = new VectorResource();
			saved.setName(inv.getArgument(6));
			return saved;
		});

		var liveRequest = new MockHttpServletRequest("POST", "/vectorResource/upload");
		liveRequest.setAttribute(QueryGrantService.ATTRIBUTE, LIVE_GRANT);
		JSONObject liveResp = controller.upload(multipart, "summary", "/Doc", "files", "doc-1", "pdf", null, null, liveRequest);
		assertTrue(liveResp.getBooleanValue("success"));
		ArgumentCaptor<VectorResource> liveCaptor = ArgumentCaptor.forClass(VectorResource.class);
		verify(vectors).saveAndAttach(liveCaptor.capture(), any(), eq("pdf"), eq("d1"));
		assertEquals("Annual Report.pdf", liveCaptor.getValue().getName());

		var sandboxRequest = new MockHttpServletRequest("POST", "/vectorResource/upload");
		sandboxRequest.setAttribute(QueryGrantService.ATTRIBUTE, SANDBOX_GRANT);
		JSONObject sandboxResp = controller.upload(multipart, "summary", "/Doc", "files", "doc-1", "pdf", null, null, sandboxRequest);
		assertTrue(sandboxResp.getBooleanValue("success"));
		assertEquals("Annual Report.pdf", ((VectorResource) sandboxResp.get("data")).getName());
		verify(writes).appendVectorAndReturn(eq("/Doc"), eq("files"), eq("doc-1"), eq("summary"), any(), eq("pdf"),
				eq("Annual Report.pdf"), eq("sb-1"), eq("d1"));
	}

	@Test
	void batchUploadAcceptsOptionalNameAndRejectsNonStringName() throws Exception {
		var controller = new VectorResourceController();
		var vectors = mock(VectorResourceService.class);
		ReflectionTestUtils.setField(controller, "vectorResourceService", vectors);
		when(vectors.saveAndAttachAll(any(), eq("d1"))).thenReturn(List.of(
				JSONObject.of("index", 0, "success", true),
				JSONObject.of("index", 1, "success", true)));

		var request = new MockHttpServletRequest("POST", "/vectorResource/upload");
		request.setAttribute(QueryGrantService.ATTRIBUTE, LIVE_GRANT);
		String items = JSON.toJSONString(List.of(
				Map.of("content", "first", "className", "/Doc", "attrName", "files", "objectId", "doc-1", "name", "memo.txt"),
				Map.of("content", "second", "className", "/Doc", "attrName", "files", "objectId", "doc-2")));

		JSONObject resp = controller.upload(null, null, null, null, null, null, null, items, request);
		assertTrue(resp.getBooleanValue("success"));
		@SuppressWarnings("unchecked")
		ArgumentCaptor<List<VectorResource>> captor = ArgumentCaptor.forClass(List.class);
		verify(vectors).saveAndAttachAll(captor.capture(), eq("d1"));
		assertEquals("memo.txt", captor.getValue().get(0).getName());
		assertNull(captor.getValue().get(1).getName());

		String invalidItems = "[{\"content\":\"first\",\"className\":\"/Doc\",\"attrName\":\"files\",\"objectId\":\"doc-1\",\"name\":123}]";
		ResponseStatusException error = assertThrows(ResponseStatusException.class,
				() -> controller.upload(null, null, null, null, null, null, null, invalidItems, request));
		assertEquals(400, error.getStatusCode().value());
	}

	@Test
	void writeFunctionAppendVectorForwardsFileNameInLiveAndSandbox() throws Exception {
		var controller = new WriteFunctionOperationController();
		var writes = mock(WriteFunctionOperationService.class);
		ReflectionTestUtils.setField(controller, "writeFunctionOperationService", writes);

		var request = new MockHttpServletRequest("POST", "/writeFunctionOperation/appendVector");
		request.setAttribute(QueryGrantService.ATTRIBUTE, SANDBOX_GRANT);
		RequestContextHolder.setRequestAttributes(new ServletRequestAttributes(request));

		JSONObject body = JSONObject.of(
				"className", "/Doc",
				"attrName", "files",
				"objectId", "doc-1",
				"text", "contract body",
				"fileBase64", Base64.getEncoder().encodeToString("pdf-bytes".getBytes(StandardCharsets.UTF_8)),
				"fileName", "uploads/contract.pdf");
		assertTrue(controller.appendVector(body).getBooleanValue("success"));
		verify(writes).appendVector(eq("/Doc"), eq("files"), eq("doc-1"), eq("contract body"),
				any(InputStream.class), eq("pdf"), eq("contract.pdf"), eq("sb-1"), eq("d1"));
	}

	@Test
	void writeFunctionServicePersistsFileNameToDaoAndObjectAttributeInBothLiveAndSandbox() throws Exception {
		Map<String, Object> docClass = Map.of("className", "/Doc", "attrs", List.of(
				Map.of("name", "id", "type", "varchar", "primaryKey", true),
				Map.of("name", "files", "type", "vector")));
		var rules = mock(JSONRuleDao.class);
		var registry = mock(DataAdapterRegistry.class);
		var configs = mock(BusinessConfigService.class);
		var dao = mock(VectorResourceDao.class);
		var sandboxes = mock(DataSandboxService.class);
		var adapter = mock(DataAdapter.class);
		var sandboxAdapter = mock(DataAdapter.class);
		var config = new BusinessConfig();

		when(rules.query("d1")).thenReturn(Map.of("classDef", List.of(docClass)));
		when(configs.get("d1")).thenReturn(config);
		when(registry.create(config, null)).thenReturn(adapter);
		when(adapter.forSandbox(any())).thenReturn(sandboxAdapter);
		when(adapter.queryVectorAttr(any(), eq("files"), eq("doc-1"))).thenReturn(new JSONArray());
		when(sandboxAdapter.sandboxClassName("sb-1", "/Doc")).thenReturn("/sb_1/Doc");
		when(sandboxAdapter.sandboxObjectId("sb-1", "/Doc", "doc-1")).thenReturn("sb-doc-1");
		when(sandboxAdapter.sandboxVectorTable("/sb_1/Doc", "files")).thenReturn("sb_1_v01");
		when(sandboxAdapter.queryVectorAttr(any(), eq("files"), eq("sb-doc-1"))).thenReturn(new JSONArray());

		when(dao.insert(any(), any(), eq("pdf"), eq("d1"))).thenAnswer(inv -> {
			VectorResource r = inv.getArgument(0);
			r.setPath("vector-_Doc-files-d1/live.pdf");
			return r;
		});
		when(dao.insert(any(), any(), eq("pdf"), eq("d1"), isNull(), eq("sb_1_v01"))).thenAnswer(inv -> {
			VectorResource r = inv.getArgument(0);
			r.setPath("sb_1_v01/sandbox.pdf");
			return r;
		});

		var service = new WriteFunctionOperationServiceImpl();
		ReflectionTestUtils.setField(service, "jsonRuleDao", rules);
		ReflectionTestUtils.setField(service, "dataAdapterRegistry", registry);
		ReflectionTestUtils.setField(service, "businessConfigService", configs);
		ReflectionTestUtils.setField(service, "vectorResourceDao", dao);
		ReflectionTestUtils.setField(service, "dataSandboxes", sandboxes);

		service.appendVector("/Doc", "files", "doc-1", "live text",
				new ByteArrayInputStream("bytes".getBytes(StandardCharsets.UTF_8)), "pdf", "live.pdf", null, "d1");
		ArgumentCaptor<JSONObject> liveUpdate = ArgumentCaptor.forClass(JSONObject.class);
		verify(adapter).updateObjects(isNull(), eq(docClass), liveUpdate.capture(), any());
		assertEquals(JSON.parseArray("[{\"path\":\"vector-_Doc-files-d1/live.pdf\",\"text\":\"live text\",\"name\":\"live.pdf\"}]"),
				liveUpdate.getValue().getJSONArray("files"));

		VectorResource sandboxSaved = service.appendVectorAndReturn("/Doc", "files", "doc-1", "sandbox text",
				new ByteArrayInputStream("bytes".getBytes(StandardCharsets.UTF_8)), "pdf", "sandbox.pdf", "sb-1", "d1");
		assertEquals("sandbox.pdf", sandboxSaved.getName());
		ArgumentCaptor<JSONObject> sandboxUpdate = ArgumentCaptor.forClass(JSONObject.class);
		verify(sandboxAdapter).updateObjects(eq("sb-1"), eq(docClass), sandboxUpdate.capture(), any());
		assertEquals(JSON.parseArray("[{\"path\":\"sb_1_v01/sandbox.pdf\",\"text\":\"sandbox text\",\"name\":\"sandbox.pdf\"}]"),
				sandboxUpdate.getValue().getJSONArray("files"));
	}

	@Test
	void resourceDownloadNamesInlineAndAttachmentResponses() throws Exception {
		var controller = new VectorResourceController();
		var vectors = mock(VectorResourceService.class);
		ReflectionTestUtils.setField(controller, "vectorResourceService", vectors);
		java.io.File file = java.nio.file.Files.createTempFile("vector-resource", ".pdf").toFile();
		java.nio.file.Files.writeString(file.toPath(), "pdf bytes", StandardCharsets.UTF_8);
		when(vectors.getFile("vector-x", "u1.pdf")).thenReturn(file);
		when(vectors.storedFileName("vector-x", "u1.pdf")).thenReturn("年度报告 中文.pdf");

		var inline = controller.download("vector-x", "u1.pdf", false);
		var attachment = controller.download("vector-x", "u1.pdf", true);
		assertEquals(org.springframework.http.MediaType.APPLICATION_PDF, inline.getHeaders().getContentType());
		String inlineDisposition = inline.getHeaders().getFirst(org.springframework.http.HttpHeaders.CONTENT_DISPOSITION);
		String attachmentDisposition = attachment.getHeaders().getFirst(org.springframework.http.HttpHeaders.CONTENT_DISPOSITION);
		assertTrue(inlineDisposition.startsWith("inline;"));
		assertTrue(attachmentDisposition.startsWith("attachment;"));
		assertTrue(inlineDisposition.contains("filename*=UTF-8''"));
		assertTrue(inlineDisposition.contains("%E4%B8%AD%E6%96%87"));
		assertTrue(attachmentDisposition.contains("%E5%B9%B4%E5%BA%A6%E6%8A%A5%E5%91%8A"));

		when(vectors.storedFileName("vector-x", "u1.pdf")).thenReturn(null);
		var fallback = controller.download("vector-x", "u1.pdf", true);
		String fallbackDisposition = fallback.getHeaders().getFirst(org.springframework.http.HttpHeaders.CONTENT_DISPOSITION);
		assertTrue(fallbackDisposition.startsWith("attachment;"));
		assertTrue(fallbackDisposition.contains("u1.pdf"));
	}
}
