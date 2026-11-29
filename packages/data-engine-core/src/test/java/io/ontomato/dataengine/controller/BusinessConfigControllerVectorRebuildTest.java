package io.ontomato.dataengine.controller;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doNothing;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.test.util.ReflectionTestUtils;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.VectorRebuildState;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.dao.KnowledgeDao;
import io.ontomato.dataengine.dao.MetricViewDao;
import io.ontomato.dataengine.dao.VectorRebuildStateDao;
import io.ontomato.dataengine.dao.VectorResourceDao;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.ai.EmbeddingService;
import io.ontomato.dataengine.service.ai.EmbeddingSelection;
import io.ontomato.dataengine.service.vector.VectorNotReadyException;
import io.ontomato.dataengine.service.vector.VectorRebuildService;
import io.ontomato.dataengine.service.vector.VectorRebuildSources;
import io.ontomato.dataengine.service.vector.VectorRebuildTracker;
import io.ontomato.dataengine.service.vector.VectorRetrievalGate;
import io.ontomato.dataengine.service.agent.AgentHttpException;
import io.ontomato.dataengine.service.vector.VectorRebuildStatus;
import io.ontomato.dataengine.util.SpringBeanUtil;

/**
 * The embedding boundary (contract interfaces 2-5): dimensions validated where the page submits,
 * the draft dimensions used for the test, rebuild state reported and started per domain.
 */
class BusinessConfigControllerVectorRebuildTest {

    private final BusinessConfigService businessConfigService = mock(BusinessConfigService.class);
    private final EmbeddingService embeddingService = mock(EmbeddingService.class);
    private final LangService langService = mock(LangService.class);
    private final VectorRebuildService vectorRebuildService = mock(VectorRebuildService.class);
    private final BusinessConfigController controller = new BusinessConfigController();
    private final VectorRebuildStateDao states = mock(VectorRebuildStateDao.class);
    private final KnowledgeDao knowledge = mock(KnowledgeDao.class);
    private final VectorRebuildTracker tracker = spy(new VectorRebuildTracker());
    private BusinessConfig stored;

    @BeforeEach
    void setUp() {
        User user = mock(User.class);
        when(user.getDomainId()).thenReturn("d1");
        IdentityService identityService = mock(IdentityService.class);
        when(identityService.getCurrentUser()).thenReturn(user);
        GenericApplicationContext context = new GenericApplicationContext();
        context.registerBean(IdentityService.class, () -> identityService);
        context.refresh();
        new SpringBeanUtil().setApplicationContext(context);
        var management = mock(ManagementRequestAccess.class);
        when(management.require(org.mockito.ArgumentMatchers.anyString())).thenReturn(user);
        ReflectionTestUtils.setField(controller, "management", management);

        stored = new BusinessConfig();


        when(businessConfigService.get("d1")).thenReturn(stored);
        when(langService.get(any(), anyString())).thenAnswer(invocation -> invocation.getArgument(1));
        ReflectionTestUtils.setField(controller, "sandboxPermissions", mock(io.ontomato.dataengine.service.SandboxPermissionService.class));
        ReflectionTestUtils.setField(controller, "businessConfigService", businessConfigService);
        ReflectionTestUtils.setField(controller, "langService", langService);
        ReflectionTestUtils.setField(controller, "vectorRebuildService", vectorRebuildService);
    }

    @Test
    void vectorRebuildStatusReportsStateProgressAndTheFailure() {
        VectorRebuildStatus status = new VectorRebuildStatus();
        status.setState(VectorRebuildStatus.State.FAILED);
        status.setTotal(7);
        status.setDone(3);
        VectorRebuildState.Failure failure = new VectorRebuildState.Failure();
        failure.setPhase(VectorRebuildState.Phase.EMBED);
        failure.setItemType(VectorRebuildState.ItemType.ACTION);
        failure.setItemId("a1");
        failure.setReason("timeout");
        status.setError(failure);
        when(vectorRebuildService.status("d1")).thenReturn(status);

        JSONObject response = controller.vectorRebuildStatus();

        assertTrue(response.getBooleanValue("success"));
        JSONObject data = response.getJSONObject("data");
        assertEquals("FAILED", data.getString("state"));
        assertTrue(data.getBooleanValue("configured"));
        assertEquals(7, data.getIntValue("total"));
        assertEquals(3, data.getIntValue("done"));
        assertEquals("EMBED", data.getJSONObject("error").getString("phase"));
        assertEquals("ACTION", data.getJSONObject("error").getString("itemType"));
        assertEquals("a1", data.getJSONObject("error").getString("itemId"));
        assertEquals("timeout", data.getJSONObject("error").getString("reason"));
    }

    @Test
    void rebuildVectorsRefusesWhenNotNeeded() {
        org.mockito.Mockito.doThrow(new IllegalStateException("Vector.rebuildNotNeeded"))
                .when(vectorRebuildService).start(eq("d1"), anyString());

        JSONObject response = controller.rebuildVectors("zh-CN");

        assertFalse(response.getBooleanValue("success"));
        assertTrue(response.getString("message").contains("Vector.rebuildNotNeeded"), response.toJSONString());
    }


    @Test
    void pauseVectorRebuildPausesThisDomainOrReportsTheRefusal() {
        assertTrue(controller.pauseVectorRebuild("zh-CN").getBooleanValue("success"));
        verify(vectorRebuildService).pause("d1", "zh-CN");

        org.mockito.Mockito.doThrow(new IllegalStateException("Vector.rebuildNotRunning"))
                .when(vectorRebuildService).pause(eq("d1"), anyString());
        JSONObject response = controller.pauseVectorRebuild("zh-CN");
        assertFalse(response.getBooleanValue("success"));
        assertTrue(response.getString("message").contains("Vector.rebuildNotRunning"), response.toJSONString());
    }

    @Test
    void unconfiguredEmbeddingReturnsASuccessfulEmptyRebuildStatus() {
        when(embeddingService.selection("d1")).thenThrow(new AgentHttpException(422, "MODEL_NOT_CONFIGURED", "No embedding model is configured"));
        installVectorService();
        JSONObject response = controller.vectorRebuildStatus();
        assertTrue(response.getBooleanValue("success"));
        JSONObject data = response.getJSONObject("data");
        assertFalse(data.getBooleanValue("configured"));
        for (String field : List.of("state", "total", "done", "error")) assertNull(data.get(field));
    }

    @Test
    void unavailableRuntimeStillReturnsAFailedStatusRequest() {
        when(embeddingService.selection("d1")).thenThrow(new AgentHttpException(503, "DEPENDENCY_UNAVAILABLE", "offline"));
        installVectorService();
        assertFalse(controller.vectorRebuildStatus().getBooleanValue("success"));
    }

    @Test
    void missingAndCurrentReadyStatesKeepTheGateFastAndReadsDoNotSeedStorage() {
        var generation = new EmbeddingSelection("current", 2);
        when(embeddingService.selection("d1")).thenReturn(generation);
        var gate = installVectorService();
        gate.requireRetrievable("d1");
        verifyNoInteractions(knowledge, tracker);
        var ready = controller.vectorRebuildStatus().getJSONObject("data");
        assertEquals("READY", ready.getString("state"));
        assertFalse(ready.getBooleanValue("canRebuild"));
        clearInvocations(knowledge, tracker);
        when(states.find("d1")).thenReturn(VectorRebuildState.of(generation, VectorRebuildState.Status.READY, true));
        gate.requireRetrievable("d1");
        verifyNoInteractions(knowledge, tracker);
        verify(states, never()).save(anyString(), any());
    }

    @Test
    void emptyStaleStateAllowsRetrievalBeforeTheStatusPageButRowsAndWorkKeepItClosed() {
        when(embeddingService.selection("d1")).thenReturn(new EmbeddingSelection("current", 2));
        when(states.find("d1")).thenReturn(VectorRebuildState.of(
                new EmbeddingSelection("previous", 2), VectorRebuildState.Status.FAILED, true));
        var gate = installVectorService();
        gate.requireRetrievable("d1");
        assertEquals("READY", controller.vectorRebuildStatus().getJSONObject("data").getString("state"));
        when(knowledge.countDomainRows("d1")).thenReturn(1);
        assertThrows(VectorNotReadyException.class, () -> gate.requireRetrievable("d1"));
        var pending = controller.vectorRebuildStatus().getJSONObject("data");
        assertEquals("PENDING", pending.getString("state"));
        assertTrue(pending.getBooleanValue("canRebuild"));
        when(knowledge.countDomainRows("d1")).thenReturn(0);
        tracker.tryStart("d1");
        assertThrows(VectorNotReadyException.class, () -> gate.requireRetrievable("d1"));
        assertEquals("RUNNING", controller.vectorRebuildStatus().getJSONObject("data").getString("state"));
        verify(states, never()).save(anyString(), any());
    }

    @Test
    void settingsChangeWithoutAHistoryRowSavesPendingForExistingOldGenerationRows() throws Exception {
        var previous = new EmbeddingSelection("previous", 2);
        var current = new EmbeddingSelection("current", 2);
        when(embeddingService.selection("d1")).thenReturn(previous, current);
        when(knowledge.countDomainRows("d1")).thenReturn(1);
        installVectorService();
        var service = spy((VectorRebuildService) ReflectionTestUtils.getField(controller, "vectorRebuildService"));
        doNothing().when(service).start(eq("d1"), any());
        var settings = JSONObject.of("embeddingModel", "current");
        assertEquals(settings, service.saveModelSettings("d1", () -> settings));
        verify(states).save("d1", VectorRebuildState.of(current, VectorRebuildState.Status.PENDING, false));
        verify(service).start(eq("d1"), any());
    }

    private VectorRetrievalGate installVectorService() {
        var resources = mock(VectorResourceDao.class);
        when(resources.listDomainTables("d1")).thenReturn(List.of());
        var sources = new VectorRebuildSources(knowledge, mock(ActionDao.class), mock(MetricViewDao.class), resources);
        ObjectProvider<VectorRebuildSources> sourceProvider = new ObjectProvider<>() {
            @Override
            public VectorRebuildSources getObject() {
                return sources;
            }
        };
        var gate = new VectorRetrievalGate();
        ReflectionTestUtils.setField(gate, "stateDao", states);
        ReflectionTestUtils.setField(gate, "businessConfigService", businessConfigService);
        ReflectionTestUtils.setField(gate, "langService", langService);
        ReflectionTestUtils.setField(gate, "embeddingService", embeddingService);
        ReflectionTestUtils.setField(gate, "rebuildTracker", tracker);
        ReflectionTestUtils.setField(gate, "vectorSources", sourceProvider);
        var service = new VectorRebuildService();
        ReflectionTestUtils.setField(service, "businessConfigService", businessConfigService);
        ReflectionTestUtils.setField(service, "embeddingService", embeddingService);
        ReflectionTestUtils.setField(service, "stateDao", states);
        ReflectionTestUtils.setField(service, "rebuildTracker", tracker);
        ReflectionTestUtils.setField(service, "vectorSources", sources);
        ReflectionTestUtils.setField(service, "retrievalGate", gate);
        ReflectionTestUtils.setField(controller, "vectorRebuildService", service);
        return gate;
    }

}
