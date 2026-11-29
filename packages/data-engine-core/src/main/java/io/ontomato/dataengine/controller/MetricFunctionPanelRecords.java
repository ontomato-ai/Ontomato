package io.ontomato.dataengine.controller;

import io.ontomato.dataengine.service.OwnerRefusal;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

final class MetricFunctionPanelRecords {
    // Preserve the whitespace trimmed by the panel catalogue's original ECMAScript search.
    private static final Pattern SEARCH_PADDING = Pattern.compile(
            "\\A[\\p{Z}\\x09-\\x0D\\uFEFF]+|[\\p{Z}\\x09-\\x0D\\uFEFF]+\\z");

    private MetricFunctionPanelRecords() {}

    static Map<String, Object> page(List<Map<String, Object>> records, Map<String, Object> parameters, boolean paged) {
        String search = (String) parameters.get("search");
        String cursor = paged ? (String) parameters.get("cursor") : null;
        Number size = paged ? (Number) parameters.get("size") : null;
        if (cursor != null && !cursor.matches("[0-9]+"))
            throw new OwnerRefusal("INVALID_CURSOR", "The cursor does not name a position in the list");
        double offset = cursor == null ? 0 : Double.parseDouble(cursor);
        String term = search == null ? "" : SEARCH_PADDING.matcher(search).replaceAll("").toLowerCase(Locale.ROOT);
        var kept = term.isEmpty() ? records : records.stream()
                .filter(record -> (record.get("label") + " " + record.getOrDefault("subtitle", ""))
                        .toLowerCase(Locale.ROOT).contains(term))
                .toList();
        int total = kept.size();
        int start = (int) Math.min(offset, total);
        int end = size == null ? total : (int) Math.min(offset + size.doubleValue(), total);
        Map<String, Object> page = new LinkedHashMap<>();
        page.put("rows", kept.subList(start, end));
        if (end < total) page.put("nextCursor", Integer.toString(end));
        page.put("total", total);
        return page;
    }
}
