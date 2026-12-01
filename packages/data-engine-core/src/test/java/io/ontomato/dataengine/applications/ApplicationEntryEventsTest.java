package io.ontomato.dataengine.applications;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class ApplicationEntryEventsTest {
    @Test void frameConversationRootsUseThePlatformConversationPanelWithoutAnApplicationFrame() {
        var entry = new ApplicationPanelUse("diagnosis", "ops-diagnosis", null, "/ops/diagnosis",
            new DefaultAgentTarget("preset", null, "ops-diagnosis"), Map.of("en", "Diagnosis"),
            null, null, null, null, "frame-conversation", null, null);

        var roots = ApplicationEntryEvents.roots("operations", List.of(entry), null);

        assertEquals(List.of("builtin-product-agents-conversation"), roots.get("operations/diagnosis").panelIds());
    }
}
