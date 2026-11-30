package io.ontomato.dataengine.service.agent;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import java.util.List;
import org.junit.jupiter.api.Test;

class OntologyGenerationBackgroundContextTest {
  @Test
  void explanationCannotOpenGenerationOrReceiveSourceAndQueryCallbacks() {
    var store = mock(OntologyAgentStore.class);
    var runtime = mock(AgentRuntimeClient.class);
    var generation = new OntologyGenerationService(
        store, runtime, null, null, null, null, null, null, null, null);
    var owner = new Owner("creator", "domain");
    var agent = OntologyGenerationService.agentId("explain");

    assertNull(OntologyGenerationService.kindForAgent(agent));
    assertThrows(AgentHttpException.class,
        () -> generation.open("explain", "function", "source", owner, false));
    assertThrows(AgentHttpException.class,
        () -> generation.openExternal("explain", "function", "source", owner, List.of(), null));
    assertThrows(AgentHttpException.class,
        () -> generation.generate("explain", "function", "prompt", "en", owner.domainId(), "source"));
    assertThrows(AgentHttpException.class,
        () -> generation.prepare("session", "run", "explain", new JSONObject(), new JSONObject(), null));
    verifyNoInteractions(store, runtime);
  }
}
