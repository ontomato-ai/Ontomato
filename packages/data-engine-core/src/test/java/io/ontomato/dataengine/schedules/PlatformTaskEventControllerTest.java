package io.ontomato.dataengine.schedules;

import static io.ontomato.dataengine.schedules.ScheduleJson.object;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class PlatformTaskEventControllerTest {
  @Test
  void queueAndHttpServiceEventsUseTheIdempotencyKeyAsTheirEventId() throws Exception {
    var service = mock(PlatformTasks.class);
    UUID eventId = UUID.randomUUID();
    when(service.event(eq("queue-trigger"), eq(eventId), any(), eq("en"), eq(false)))
        .thenReturn(object("id", "scheduled-run"));
    var http = MockMvcBuilders.standaloneSetup(
        new PlatformTaskController(service, mock(io.ontomato.dataengine.service.LangService.class))).build();

    http.perform(post("/platform/triggers/{id}/events", "queue-trigger")
            .header("Idempotency-Key", eventId)
            .contentType(MediaType.APPLICATION_JSON)
            .content("{\"payload\":{\"orderId\":\"o-1\"}}"))
        .andExpect(status().isAccepted())
        .andExpect(jsonPath("$.id").value("scheduled-run"));

    verify(service).event(eq("queue-trigger"), eq(eventId),
        argThat(value -> "o-1".equals(value.at("/payload/orderId").asText())), eq("en"), eq(false));
  }

  @Test
  void cancelsOneTriggerRunByItsBackendId() throws Exception {
    var service = mock(PlatformTasks.class);
    UUID runId = UUID.randomUUID();
    when(service.cancel(eq("queue-trigger"), eq(runId), any(), eq("en")))
        .thenReturn(object("id", runId.toString(), "status", "cancelled"));
    var http = MockMvcBuilders.standaloneSetup(
        new PlatformTaskController(service, mock(io.ontomato.dataengine.service.LangService.class))).build();

    http.perform(post("/platform/triggers/{id}/runs/{runId}/cancel", "queue-trigger", runId)
            .contentType(MediaType.APPLICATION_JSON)
            .content("{\"reason\":\"No longer needed\"}"))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.status").value("cancelled"));

    verify(service).cancel(eq("queue-trigger"), eq(runId),
        argThat(value -> "No longer needed".equals(value.path("reason").asText())), eq("en"));
  }

  @Test
  void retriesOneTriggerRunWithANewIdempotencyKey() throws Exception {
    var service = mock(PlatformTasks.class);
    UUID sourceRunId = UUID.randomUUID();
    UUID retryId = UUID.randomUUID();
    when(service.retry("queue-trigger", sourceRunId, retryId, "en"))
        .thenReturn(object("id", retryId.toString(), "status", "queued"));
    var http = MockMvcBuilders.standaloneSetup(
        new PlatformTaskController(service, mock(io.ontomato.dataengine.service.LangService.class))).build();

    http.perform(post("/platform/triggers/{id}/runs/{runId}/retry", "queue-trigger", sourceRunId)
            .header("Idempotency-Key", retryId))
        .andExpect(status().isAccepted())
        .andExpect(jsonPath("$.status").value("queued"));

    verify(service).retry("queue-trigger", sourceRunId, retryId, "en");
  }
}
