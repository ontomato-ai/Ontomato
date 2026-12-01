package io.ontomato.dataengine.service.impl;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.VectorResource;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.dao.JSONRuleDao;
import io.ontomato.dataengine.dao.VectorResourceDao;
import io.ontomato.dataengine.dataAdapter.DataAdapter;
import io.ontomato.dataengine.dataAdapter.DataAdapterRegistry;
import io.ontomato.dataengine.service.BusinessConfigService;

/** Uploading or deleting a vector resource keeps the object's vector attribute in step, through the domain's adapter. */
class VectorResourceServiceImplTest {

	private static final Map<String, Object> PRODUCT = Map.of("className", "/Product", "attrs", List.of(
			Map.of("name", "code", "type", "varchar", "primaryKey", true),
			Map.of("name", "photos", "type", "vector"),
			Map.of("name", "disabledPhotos", "type", "vector", "enable", false)));

	private final VectorResourceServiceImpl service = new VectorResourceServiceImpl();
	private final VectorResourceDao vectorResourceDao = mock(VectorResourceDao.class);
	private final DataAdapterRegistry registry = mock(DataAdapterRegistry.class);
	private final DataAdapter adapter = mock(DataAdapter.class);
	private final BusinessConfig businessConfig = new BusinessConfig();
	private final Map<String, Object> jsonRule = Map.of("classDef", List.of(PRODUCT));

	@BeforeEach
	void wire() throws Exception {
		JSONRuleDao jsonRuleDao = mock(JSONRuleDao.class);
		when(jsonRuleDao.query("d1")).thenReturn(jsonRule);
		BusinessConfigService businessConfigService = mock(BusinessConfigService.class);
		when(businessConfigService.get("d1")).thenReturn(businessConfig);
		when(registry.create(businessConfig, jsonRule)).thenReturn(adapter);
		when(adapter.queryVectorAttr(PRODUCT, "photos", "P1"))
				.thenReturn(JSON.parseArray("[{\"path\":\"idx/old.png\",\"text\":\"old\"}]"));
		ReflectionTestUtils.setField(service, "vectorResourceDao", vectorResourceDao);
		ReflectionTestUtils.setField(service, "jsonRuleDao", jsonRuleDao);
		ReflectionTestUtils.setField(service, "businessConfigService", businessConfigService);
		ReflectionTestUtils.setField(service, "dataAdapterRegistry", registry);
	}

	@Test
	void uploadAppendsTheOriginalTextUnderTheRelationalPrimaryKey() throws Exception {
		InputStream file = new ByteArrayInputStream(new byte[] {1});
		when(vectorResourceDao.insert(any(), eq(file), eq("png"), eq("d1"), isNull())).thenAnswer(call -> {
			VectorResource saved = call.getArgument(0);
			saved.setPath("idx/new.png");
			saved.setContent("cleaned");
			return saved;
		});

		service.saveAndAttach(resource("a red car"), file, "png", "d1");

		JSONObject[] update = capturedUpdate();
		assertEquals(JSON.parseArray("[{\"path\":\"idx/old.png\",\"text\":\"old\"},{\"path\":\"idx/new.png\",\"text\":\"a red car\"}]"),
				update[0].getJSONArray("photos"));
		assertEquals(where("code", "P1"), update[1]);
	}

	@Test
	void uploadWithOriginalFileNameAttachesNameAndBlankNameOmitsIt() throws Exception {
		InputStream file = new ByteArrayInputStream(new byte[] {1});
		when(vectorResourceDao.insert(any(), eq(file), eq("pdf"), eq("d1"), isNull())).thenAnswer(call -> {
			VectorResource saved = call.getArgument(0);
			saved.setPath("idx/doc.pdf");
			saved.setContent("cleaned");
			return saved;
		});

		VectorResource named = resource("quarterly report");
		named.setName("dir/Q1 Report.pdf");
		service.saveAndAttach(named, file, "pdf", "d1");

		JSONObject[] update = capturedUpdate();
		assertEquals(JSON.parseArray("[{\"path\":\"idx/old.png\",\"text\":\"old\"},{\"path\":\"idx/doc.pdf\",\"text\":\"quarterly report\",\"name\":\"Q1 Report.pdf\"}]"),
				update[0].getJSONArray("photos"));
		assertEquals(where("code", "P1"), update[1]);
	}

	@Test
	void batchUploadPreservesOptionalNamePerItem() throws Exception {
		var embeddingService = mock(io.ontomato.dataengine.service.ai.EmbeddingService.class);
		var retrievalGate = mock(io.ontomato.dataengine.service.vector.VectorRetrievalGate.class);
		ReflectionTestUtils.setField(service, "embeddingService", embeddingService);
		ReflectionTestUtils.setField(service, "retrievalGate", retrievalGate);
		when(retrievalGate.write(eq("d1"), any())).thenAnswer(call -> call.<java.util.function.Supplier<?>>getArgument(1).get());
		when(vectorResourceDao.replace(any())).thenAnswer(call -> call.getArgument(0));
		when(embeddingService.embedAll(eq(List.of("first text", "second text")), eq("d1")))
				.thenReturn(List.of(new float[] {1f}, new float[] {2f}));
		when(vectorResourceDao.insert(any(), isNull(), isNull(), eq("d1"), any())).thenAnswer(call -> {
			VectorResource saved = call.getArgument(0);
			String normalized = VectorResource.normalizeName(saved.getName());
			saved.setName(normalized);
			saved.setPath("idx/" + (normalized == null ? "unnamed.txt" : "named.txt"));
			return saved;
		});

		VectorResource first = resource("first text");
		first.setName("notes.txt");
		VectorResource second = resource("second text");
		second.setName("   ");

		List<JSONObject> results = service.saveAndAttachAll(List.of(first, second), "d1");
		assertEquals(2, results.size());
		assertTrue(results.get(0).getBooleanValue("success"));
		assertTrue(results.get(1).getBooleanValue("success"));

		ArgumentCaptor<JSONObject> setValues = ArgumentCaptor.forClass(JSONObject.class);
		verify(adapter, org.mockito.Mockito.times(2)).updateObjects(eq(null), eq(PRODUCT), setValues.capture(), any());
		assertEquals(JSON.parseArray("[{\"path\":\"idx/old.png\",\"text\":\"old\"},{\"path\":\"idx/named.txt\",\"text\":\"first text\",\"name\":\"notes.txt\"}]"),
				setValues.getAllValues().get(0).getJSONArray("photos"));
		assertEquals(JSON.parseArray("[{\"path\":\"idx/old.png\",\"text\":\"old\"},{\"path\":\"idx/unnamed.txt\",\"text\":\"second text\"}]"),
				setValues.getAllValues().get(1).getJSONArray("photos"));
	}

	@Test
	void deleteDropsTheEntryUnderTheModelPrimaryKey() throws Exception {
		service.deleteAndDetach("/Product", "photos", "P1", "idx/old.png", "d1");

		verify(vectorResourceDao).delete("/Product", "photos", "P1", "idx/old.png", "d1");
		JSONObject[] update = capturedUpdate();
		assertEquals(JSON.parseArray("[]"), update[0].getJSONArray("photos"));
		// Design 3: the core writes back by the model key for every adapter; M3's id is its own adapter's concern.
		assertEquals(where("code", "P1"), update[1]);
	}

	@Test
	void textOnlyUploadSavesTxtResourceAndAttaches() throws Exception {
		when(vectorResourceDao.insert(any(), eq(null), eq(null), eq("d1"), isNull())).thenAnswer(call -> {
			VectorResource saved = call.getArgument(0);
			saved.setPath("idx/text.txt");
			saved.setContent("cleaned");
			return saved;
		});

		service.saveAndAttach(resource("pure text"), null, null, "d1");

		JSONObject[] update = capturedUpdate();
		assertEquals(JSON.parseArray("[{\"path\":\"idx/old.png\",\"text\":\"old\"},{\"path\":\"idx/text.txt\",\"text\":\"pure text\"}]"),
				update[0].getJSONArray("photos"));
		assertEquals(where("code", "P1"), update[1]);
	}

	@Test
	void attachFailureRollsBackSavedResourceAndThrows() throws Exception {
		when(vectorResourceDao.insert(any(), any(), any(), eq("d1"), isNull())).thenAnswer(call -> {
			VectorResource saved = call.getArgument(0);
			saved.setPath("idx/new.png");
			return saved;
		});
		doThrow(new RuntimeException("adapter down")).when(adapter).updateObjects(any(), any(), any(), any());

		assertThrows(RuntimeException.class, () -> service.saveAndAttach(resource("text"), null, null, "d1"));

		verify(vectorResourceDao).delete("/Product", "photos", "P1", "idx/new.png", "d1");
	}

	@Test
	void rollbackFailureIsSuppressedWhenAttachFails() throws Exception {
		when(vectorResourceDao.insert(any(), any(), any(), eq("d1"), isNull())).thenAnswer(call -> {
			VectorResource saved = call.getArgument(0);
			saved.setPath("idx/new.png");
			return saved;
		});
		doThrow(new RuntimeException("adapter down")).when(adapter).updateObjects(any(), any(), any(), any());
		RuntimeException rollbackEx = new RuntimeException("rollback down");
		doThrow(rollbackEx).when(vectorResourceDao).delete("/Product", "photos", "P1", "idx/new.png", "d1");

		RuntimeException thrown = assertThrows(RuntimeException.class, () -> service.saveAndAttach(resource("text"), null, null, "d1"));
		assertTrue(List.of(thrown.getSuppressed()).contains(rollbackEx));
	}

	@Test
	void nonExistentClassDefIsRejectedBeforeSave() {
		VectorResource res = resource("text");
		res.setClassName("/NonExistent");

		assertThrows(IllegalArgumentException.class, () -> service.saveAndAttach(res, null, null, "d1"));
		verifyNoInteractions(vectorResourceDao);
	}

	@Test
	void uploadRejectsUndeclaredNonVectorAndDisabledAttributesBeforeTouchingAdapterOrDao() {
		for (String badAttr : List.of("missing", "code", "disabledPhotos", "p/../../../adapters/evil", "")) {
			VectorResource res = resource("text");
			res.setAttrName(badAttr);
			assertThrows(IllegalArgumentException.class, () -> service.saveAndAttach(res, null, null, "d1"), badAttr);
		}
		verifyNoInteractions(adapter);
		verifyNoInteractions(vectorResourceDao);
	}

	@Test
	void batchUploadRejectsUndeclaredOrNonVectorAttributeWithoutEmbeddingOrSaving() {
		var embeddingService = mock(io.ontomato.dataengine.service.ai.EmbeddingService.class);
		var retrievalGate = mock(io.ontomato.dataengine.service.vector.VectorRetrievalGate.class);
		when(retrievalGate.write(eq("d1"), any())).thenAnswer(inv -> ((java.util.function.Supplier<?>) inv.getArgument(1)).get());
		ReflectionTestUtils.setField(service, "embeddingService", embeddingService);
		ReflectionTestUtils.setField(service, "retrievalGate", retrievalGate);

		VectorResource bad = resource("text");
		bad.setAttrName("p/../../../adapters/evil");
		List<JSONObject> results = service.saveAndAttachAll(List.of(bad), "d1");

		assertEquals(1, results.size());
		assertEquals(false, results.get(0).getBooleanValue("success"));
		verifyNoInteractions(embeddingService);
		verifyNoInteractions(adapter);
		verifyNoInteractions(vectorResourceDao);
	}

	@Test
	void rebuildIndexRequiresDeclaredClassAndVectorAttribute() {
		service.rebuildIndex("/Product", "photos", "d1");
		verify(vectorResourceDao).rebuildIndex("/Product", "photos", "d1");

		assertThrows(IllegalArgumentException.class, () -> service.rebuildIndex("/NonExistent", "photos", "d1"));
		assertThrows(IllegalArgumentException.class, () -> service.rebuildIndex("/Product", "missing", "d1"));
		assertThrows(IllegalArgumentException.class, () -> service.rebuildIndex("/Product", "code", "d1"));
		assertThrows(IllegalArgumentException.class, () -> service.rebuildIndex("/Product", "disabledPhotos", "d1"));
		assertThrows(IllegalArgumentException.class, () -> service.rebuildIndex("/Product", "p/../../../etc", "d1"));
		verify(vectorResourceDao, never()).rebuildIndex(eq("/NonExistent"), any(), any());
		verify(vectorResourceDao, never()).rebuildIndex(eq("/Product"), eq("missing"), any());
		verify(vectorResourceDao, never()).rebuildIndex(eq("/Product"), eq("p/../../../etc"), any());
	}

	@Test
	void deleteRejectsUndeclaredAttributeBeforeTouchingAdapterOrDao() {
		assertThrows(IllegalArgumentException.class,
				() -> service.deleteAndDetach("/Product", "p/../../../evil", "P1", "idx/old.png", "d1"));
		verifyNoInteractions(adapter);
		verifyNoInteractions(vectorResourceDao);
	}

	@Test
	void nonExistentObjectUploadFailsWithoutLeavingFileOrRecord() throws Exception {
		when(adapter.queryVectorAttr(PRODUCT, "photos", "P1"))
				.thenThrow(new IllegalArgumentException("Object P1 of class /Product does not exist"));

		InputStream file = new ByteArrayInputStream(new byte[] {1});
		assertThrows(IllegalArgumentException.class, () -> service.saveAndAttach(resource("text"), file, "png", "d1"));
		verifyNoInteractions(vectorResourceDao);
	}

	@Test
	void nonExistentObjectDeleteFailsWithoutTouchingDao() throws Exception {
		when(adapter.queryVectorAttr(PRODUCT, "photos", "P1"))
				.thenThrow(new IllegalArgumentException("Object P1 of class /Product does not exist"));

		assertThrows(IllegalArgumentException.class,
				() -> service.deleteAndDetach("/Product", "photos", "P1", "idx/old.png", "d1"));
		verifyNoInteractions(vectorResourceDao);
	}

	@Test
	void aRejectedDeleteLeavesTheObjectUntouched() throws Exception {
		doThrow(new IllegalArgumentException("not found")).when(vectorResourceDao)
				.delete("/Product", "photos", "P1", "idx/other.png", "d1");

		assertThrows(IllegalArgumentException.class,
				() -> service.deleteAndDetach("/Product", "photos", "P1", "idx/other.png", "d1"));
		verify(adapter, never()).updateObjects(any(), any(), any(), any());
	}

	private VectorResource resource(String content) {
		VectorResource resource = new VectorResource();
		resource.setClassName("/Product");
		resource.setAttrName("photos");
		resource.setObjectId("P1");
		resource.setContent(content);
		return resource;
	}

	private JSONObject[] capturedUpdate() throws Exception {
		ArgumentCaptor<JSONObject> setValues = ArgumentCaptor.forClass(JSONObject.class);
		ArgumentCaptor<JSONObject> where = ArgumentCaptor.forClass(JSONObject.class);
		verify(adapter).updateObjects(eq(null), eq(PRODUCT), setValues.capture(), where.capture());
		return new JSONObject[] {setValues.getValue(), where.getValue()};
	}

	private static JSONObject where(String field, String value) {
		JSONObject where = new JSONObject();
		where.put("field", field);
		where.put("operator", "=");
		where.put("value", value);
		return where;
	}
}
