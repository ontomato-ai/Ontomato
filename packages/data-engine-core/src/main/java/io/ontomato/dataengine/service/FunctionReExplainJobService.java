package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.core.bean.User;
import java.util.List;

/**
 * Function-owned repeatable batch re-explanation management operation.
 * Used both by 128 dev data migration and by 4.1.9 -> 5.0 post-upgrade explanation backfill.
 */
public interface FunctionReExplainJobService {
  JSONObject start(List<String> ids, boolean missingOnly, User user, String lang);

  JSONObject status(String jobId, String domainId);

  JSONObject latest(String domainId);
}
