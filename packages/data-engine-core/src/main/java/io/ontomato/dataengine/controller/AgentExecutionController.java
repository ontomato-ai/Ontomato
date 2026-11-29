package io.ontomato.dataengine.controller;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess.Owned;

import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.WorkbenchServiceAuthentication;
import io.ontomato.dataengine.service.agent.AgentHttpException;
import io.ontomato.dataengine.service.identity.AgentExecutionSettings;
import jakarta.servlet.http.HttpServletRequest;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.context.annotation.Bean;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@Owned
public class AgentExecutionController {
  public static final String INTERNAL_PATH = "/internal/agent-execution/**";
  private final WorkbenchServiceAuthentication authentication;
  private final AgentExecutionSettings settings;
  private final LangService messages;
  public AgentExecutionController(WorkbenchServiceAuthentication authentication, AgentExecutionSettings settings,
      LangService messages) {
    this.authentication = authentication;
    this.settings = settings;
    this.messages = messages;
  }
  @GetMapping("/platform/agent-execution/options")
  public AgentExecutionSettings.Options options(HttpServletRequest request,
      @RequestParam(defaultValue = "") String keyword, @RequestParam(defaultValue = "1") int pageNum,
      @RequestParam(defaultValue = "20") int pageSize, @RequestParam(required = false) String selected) {
    requirePage(pageNum, pageSize);
    if (selected != null && selected.isBlank())
      throw AgentHttpException.invalid("Selected user id must not be blank");
    return settings.options(request, keyword, pageNum, pageSize, selected);
  }

  @Bean
  WorkbenchPanelRead executionUserOptions() {
    return new WorkbenchPanelRead("platform:User", "options", (subject, parameters) -> {
      if (!(parameters.getOrDefault("keyword", "") instanceof String keyword))
        throw invalidPanelInput("Keyword must be text");
      int pageNum = 1;
      int pageSize = 20;
      if (parameters.containsKey("page")) {
        if (!(parameters.get("page") instanceof Map<?, ?> page) || page.size() != 2
            || !(page.get("number") instanceof Integer number) || number < 1
            || !(page.get("size") instanceof Integer size) || size < 1)
          throw invalidPanelInput("Invalid page");
        pageNum = number;
        pageSize = size;
      }
      requirePage(pageNum, pageSize);
      var members = settings.options(subject, keyword, pageNum, pageSize);
      var options = new ArrayList<PanelOption>(members.size() + 1);
      if (pageNum == 1) options.add(readerOption(LocaleContextHolder.getLocale().toLanguageTag()));
      for (var member : members)
        options.add(new PanelOption(member.id(), member.id(), member.name(), null));
      return new PanelOptionList(options);
    });
  }

  @Bean
  WorkbenchPanelRead executionUserResolve() {
    return new WorkbenchPanelRead("platform:User", "resolve", (subject, parameters) -> {
      if (!(parameters.get("values") instanceof List<?> values))
        throw invalidPanelInput("Selected user values must be an array");
      var ids = new ArrayList<String>(values.size());
      for (var value : values) {
        if (value == null) continue;
        if (!(value instanceof String id) || id.isEmpty())
          throw invalidPanelInput("Selected user value must be a non-empty id or null");
        ids.add(id);
      }
      for (var id : ids) {
        if (id.isBlank())
          throw AgentHttpException.invalid("Selected user id must not be blank");
      }
      var selected = settings.selected(subject, ids).iterator();
      String language = LocaleContextHolder.getLocale().toLanguageTag();
      var options = new ArrayList<PanelOption>(values.size());
      for (var value : values) {
        if (value == null) {
          options.add(readerOption(language));
        } else {
          var member = selected.next();
          if (member == null)
            throw new AgentHttpException(500, "PANEL_READ_OWNER_RESPONSE_INVALID", "Unable to resolve execution identity");
          var unavailable = member.available() ? null
              : Map.of("reason", messages.get(language,
                  "panels.agentOptions." + (member.reason() == null ? "unavailable" : member.reason())));
          options.add(new PanelOption(member.id(), member.id(), member.name(), unavailable));
        }
      }
      return new PanelOptionList(options);
    });
  }

  private record PanelOptionList(List<PanelOption> options) {}

  private record PanelOption(String primaryKey, @JsonInclude(JsonInclude.Include.ALWAYS) String value,
      String label, @JsonInclude(JsonInclude.Include.NON_NULL) Map<String, String> unavailable) {}

  private PanelOption readerOption(String language) {
    return new PanelOption("@default", null, messages.get(language, "panels.agentOptions.executionOwn"), null);
  }

  private static AgentHttpException invalidPanelInput(String message) {
    return new AgentHttpException(400, "PANEL_READ_INPUT_INVALID", message);
  }

  private static void requirePage(int pageNum, int pageSize) {
    if (pageNum < 1 || pageSize < 1 || pageSize > 100)
      throw AgentHttpException.invalid("Invalid page");
  }

  @PostMapping("/internal/agent-execution/validate-setting")
  @ResponseStatus(HttpStatus.NO_CONTENT)
  public void validate(HttpServletRequest request, @RequestBody AgentExecutionSettings.Setting body) {
    authentication.authenticate(request);
    settings.validate(body, request);
  }
  @PostMapping("/internal/agent-execution/prepare-setting")
  @ResponseStatus(HttpStatus.NO_CONTENT)
  public void prepare(HttpServletRequest request, @RequestBody AgentExecutionSettings.Setting body) {
    authentication.authenticate(request);
    settings.prepare(body, request);
  }
  @PostMapping("/internal/agent-execution/resolve")
  public AgentExecutionSettings.Execution resolve(HttpServletRequest request, @RequestBody AgentExecutionSettings.Resolution body) {
    authentication.authenticate(request);
    if (body.agentId() == null || body.agentId().isBlank())
      throw io.ontomato.dataengine.service.agent.AgentHttpException.invalid("Agent id is required");
    return settings.resolve(body);
  }
}
