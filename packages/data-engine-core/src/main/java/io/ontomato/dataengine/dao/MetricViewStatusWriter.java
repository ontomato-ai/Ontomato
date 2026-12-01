package io.ontomato.dataengine.dao;

import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.service.OwnerRefusal;
import java.util.Set;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/** The MetricView owner's status-only write, shared by the runtime and the release upgrade. */
@Component
public final class MetricViewStatusWriter {
  private static final Set<String> STATUSES = Set.of(
      MetricView.STATUS_PENDING_REVIEW, MetricView.STATUS_PUBLISHED, MetricView.STATUS_UNUSED);

  private final JdbcTemplate jdbc;

  public MetricViewStatusWriter(JdbcTemplate jdbc) {
    this.jdbc = jdbc;
  }

  public static void requireStatus(String status) {
    if (status == null || !STATUSES.contains(status)) {
      throw new OwnerRefusal("METRIC_VIEW_STATUS_INVALID", "status: expected PENDING_REVIEW, PUBLISHED or UNUSED");
    }
  }

  public void save(MetricView metric) {
    long timestamp = System.currentTimeMillis();
    boolean previouslyPublished = jdbc.queryForObject(
        "UPDATE " + MetricViewSchema.TABLE_NAME + " SET status = ?, modify_timestamp = ?, "
            + "reviewed_by = COALESCE(?, reviewed_by), previously_published = "
            + "previously_published OR (status IS NOT DISTINCT FROM ?) OR ? "
            + "WHERE id = ? AND domain_id = ? RETURNING previously_published",
        Boolean.class, metric.getStatus(), timestamp, metric.getReviewedBy(), MetricView.STATUS_PUBLISHED,
        MetricView.STATUS_PUBLISHED.equals(metric.getStatus()), metric.getId(), metric.getDomainId());
    metric.setModifyTimestamp(timestamp);
    metric.setPreviouslyPublished(previouslyPublished);
  }

  /** Apply the existing schema before the first offline status write. */
  public void ensureSchema() {
    new MetricViewSchema(jdbc).initialize();
  }

  /** Keep the current status of an already-unpublished metric backed by an upgrade placeholder. */
  public String withdrawPlaceholderMetric(String domainId, String metricId, String functionId) {
    String before = jdbc.queryForObject(
        "SELECT status FROM " + MetricViewSchema.TABLE_NAME + " WHERE id = ? AND domain_id = ? AND function_id = ?",
        String.class, metricId, domainId, functionId);
    if (!MetricView.STATUS_PUBLISHED.equals(before)) {
      return before;
    }
    var metric = new MetricView();
    metric.setId(metricId);
    metric.setDomainId(domainId);
    metric.setStatus(MetricView.STATUS_UNUSED);
    save(metric);
    return metric.getStatus();
  }
}
