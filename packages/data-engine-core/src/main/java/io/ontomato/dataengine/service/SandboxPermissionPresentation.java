package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSONObject;
import org.springframework.stereotype.Service;

@Service
public class SandboxPermissionPresentation {
    private final LangService langService;

    public SandboxPermissionPresentation(LangService langService) {
        this.langService = langService;
    }

    public record Display(String status, String detail, String tone) {
    }

    public Display present(JSONObject capability, String locale) {
        String status = capability.getString("status");
        String tone = switch (status) {
            case "passed" -> "success";
            case "failed" -> "danger";
            case "unsupported" -> "info";
            case "unchecked" -> "warning";
            default -> throw new IllegalArgumentException("Unknown sandbox permission status: " + status);
        };
        String key = "panels.dataAdapters.sandbox." + status;
        return new Display(langService.get(locale, key),
                langService.get(locale, key + "Detail").replace("{reason}", capability.getString("reason")), tone);
    }
}
