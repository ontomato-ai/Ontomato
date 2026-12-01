package io.ontomato.dataengine.schedules;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class QueuePolicyTest {
  @Test
  void keepsOneOrderingKeySerialWithoutBlockingOtherPartitions() {
    var first = candidate("order-1", "customer-a", 2);
    var second = candidate("order-2", "customer-a", 2);
    var other = candidate("order-3", "customer-b", 2);

    assertEquals(List.of(first.id(), other.id()),
        QueuePolicy.admissible(List.of(first, second, other), Map.of(), Set.of()));
    assertEquals(List.of(),
        QueuePolicy.admissible(List.of(first, second, other), Map.of("task", 2), Set.of()));
    assertEquals(List.of(other.id()),
        QueuePolicy.admissible(List.of(first, second, other), Map.of("task", 1),
            Set.of("task:customer-a")));
  }

  @Test
  void enforcesPerTriggerConcurrencyAcrossPartitions() {
    var first = candidate("order-1", "customer-a", 2);
    var second = candidate("order-2", "customer-b", 2);
    var third = candidate("order-3", "customer-c", 2);

    assertEquals(List.of(first.id(), second.id()),
        QueuePolicy.admissible(List.of(first, second, third), Map.of("task", 0), Set.of()));
    assertEquals(List.of(first.id()),
        QueuePolicy.admissible(List.of(first, second, third), Map.of("task", 1), Set.of()));
  }

  private static TaskStore.QueueCandidate candidate(String id, String orderingKey, int maxConcurrency) {
    return new TaskStore.QueueCandidate(UUID.nameUUIDFromBytes(id.getBytes()), "task", orderingKey, maxConcurrency);
  }
}
