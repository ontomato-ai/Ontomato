package io.ontomato.dataengine.schedules;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/** Pure admission policy for queued trigger events. */
final class QueuePolicy {
  private QueuePolicy() {}

  static List<UUID> admissible(
      List<TaskStore.QueueCandidate> queued,
      Map<String, Integer> runningCounts,
      Set<String> runningOrderingKeys
  ) {
    var counts = new HashMap<>(runningCounts);
    var active = new HashSet<>(runningOrderingKeys);
    var blocked = new HashSet<String>();
    var admitted = new ArrayList<UUID>();
    for (var candidate : queued) {
      String partition = partition(candidate);
      if (partition != null && (active.contains(partition) || blocked.contains(partition))) continue;
      int running = counts.getOrDefault(candidate.taskId(), 0);
      if (running >= candidate.maxConcurrency()) {
        if (partition != null) blocked.add(partition);
        continue;
      }
      admitted.add(candidate.id());
      counts.put(candidate.taskId(), running + 1);
      if (partition != null) active.add(partition);
    }
    return admitted;
  }

  private static String partition(TaskStore.QueueCandidate candidate) {
    return candidate.orderingKey() == null ? null
        : candidate.taskId() + ':' + candidate.orderingKey();
  }
}
