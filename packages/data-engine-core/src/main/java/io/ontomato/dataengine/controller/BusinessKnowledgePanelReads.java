package io.ontomato.dataengine.controller;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.dao.KnowledgeEntity;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.regex.Pattern;

final class BusinessKnowledgePanelReads {
    private static final String LABEL_PREFIX = "Admin.knowledge.panel.";
    // JavaScript whitespace includes Unicode space separators and the BOM.
    private static final Pattern SEARCH_WHITESPACE = Pattern.compile("[\\s\\p{Zs}\\u2028\\u2029\\uFEFF]+");
    private static final Pattern ARRAY_INDEX = Pattern.compile("0|[1-9][0-9]{0,9}");

    private BusinessKnowledgePanelReads() {}

    static JSONObject query(Map<String, KnowledgeEntity> entries, Map<String, JSONObject> submissions,
            String search, String status, String lang, LangService langService) {
        entries.values().forEach(BusinessKnowledgePanelReads::requireCompleteTags);
        var terms = searchTerms(search);
        var text = BussinessKnowledgeForm.entryText(lang, langService);
        var rows = entries.entrySet().stream()
                .filter(item -> "all".equals(status) || isApproved(item.getValue()) == "approved".equals(status))
                .filter(item -> matches(item.getValue(), terms))
                .map(item -> new RankedEntry(item.getValue(), titleHits(item.getValue(), terms), arrayIndexOrder(item.getKey())))
                .sorted(Comparator.comparingInt(RankedEntry::titleHits).reversed().thenComparingLong(RankedEntry::arrayIndexOrder))
                .map(item -> row(item.entry(), submissions.get(item.entry().getKnowledgeID()), terms, true, text, lang, langService))
                .toList();
        return JSONObject.of("rows", rows, "total", rows.size());
    }

    static List<JSONObject> counts(Collection<KnowledgeEntity> entries, String search, String lang, LangService langService) {
        entries.forEach(BusinessKnowledgePanelReads::requireCompleteTags);
        var terms = searchTerms(search);
        int all = 0;
        int approved = 0;
        for (var entry : entries) {
            if (matches(entry, terms)) {
                all++;
                if (isApproved(entry)) approved++;
            }
        }
        var labels = BussinessKnowledgeForm.statusLabels(lang, langService);
        return List.of(
                JSONObject.of("key", "all", "label", langService.get(lang, LABEL_PREFIX + "statusAll"), "count", all),
                JSONObject.of("key", "pending", "label", labels.getString("pendingName"), "count", all - approved),
                JSONObject.of("key", "approved", "label", labels.getString("approvedName"), "count", approved));
    }

    static JSONObject record(KnowledgeEntity entry, JSONObject submission, String search, String lang, LangService langService) {
        requireCompleteTags(entry);
        var terms = searchTerms(search);
        return row(entry, submission, terms, matches(entry, terms), BussinessKnowledgeForm.entryText(lang, langService), lang, langService);
    }

    private static List<String> searchTerms(String search) {
        return search == null ? List.of() : SEARCH_WHITESPACE.splitAsStream(search).filter(term -> !term.isEmpty()).toList();
    }

    private static List<String> tags(KnowledgeEntity entry) {
        return entry.getKnowledgeTags() == null ? List.of() : entry.getKnowledgeTags();
    }

    private static void requireCompleteTags(KnowledgeEntity entry) {
        if (tags(entry).stream().anyMatch(Objects::isNull)) {
            throw new OwnerRefusal("PANEL_READ_OWNER_RESPONSE_INVALID", "Business knowledge has invalid tags.");
        }
    }

    private static boolean isApproved(KnowledgeEntity entry) {
        return entry.getStatus() == 1;
    }

    private static boolean matches(KnowledgeEntity entry, List<String> terms) {
        var tags = tags(entry);
        return terms.stream().allMatch(term -> find(entry.getKnowledgeTitle(), term, 0) >= 0
                || find(entry.getKnowledgeText(), term, 0) >= 0
                || tags.stream().anyMatch(tag -> find(tag, term, 0) >= 0));
    }

    private static int titleHits(KnowledgeEntity entry, List<String> terms) {
        return (int) terms.stream().filter(term -> find(entry.getKnowledgeTitle(), term, 0) >= 0).count();
    }

    // Object.values in the former reader visited array-index keys first in numeric order.
    private static long arrayIndexOrder(String key) {
        long index = ARRAY_INDEX.matcher(key).matches() ? Long.parseLong(key) : Long.MAX_VALUE;
        return index < 0xffffffffL ? index : Long.MAX_VALUE;
    }

    private record RankedEntry(KnowledgeEntity entry, int titleHits, long arrayIndexOrder) {}

    private static int find(String text, String term, int from) {
        for (int index = from; index <= text.length() - term.length(); index++) {
            if (text.regionMatches(true, index, term, 0, term.length())) return index;
        }
        return -1;
    }

    private static String summary(String text, List<String> terms) {
        int first = terms.stream().mapToInt(term -> find(text, term, 0)).filter(index -> index >= 0).min().orElse(0);
        return first > 24 ? "…" + text.substring(first - 12) : text;
    }

    private static JSONObject row(KnowledgeEntity entry, JSONObject submission, List<String> terms, boolean matches,
            JSONObject text, String lang, LangService langService) {
        String label = entry.getKnowledgeTitle();
        String content = entry.getKnowledgeText();
        String subtitle = summary(content, terms);
        var tags = tags(entry);
        String displayTags = String.join(", ", tags);
        boolean approved = isApproved(entry);
        var fieldLabels = new JSONObject(text.getJSONObject("fieldLabels"));
        var fields = JSONObject.of("knowledgeText", content, "knowledgeTags", displayTags,
                "status", text.getString(approved ? "approvedName" : "pendingName"));
        if (submission != null) {
            fieldLabels.put("submissionConversation", langService.get(lang, LABEL_PREFIX + "submissionConversation"));
            fieldLabels.put("submissionQuote", langService.get(lang, LABEL_PREFIX + "submissionQuote"));
            fields.put("submissionConversation", submission.getString("session_id") + " / " + submission.getString("run_id"));
            fields.put("submissionQuote", submission.getString("quote"));
        }
        var row = JSONObject.of("primaryKey", entry.getKnowledgeID(), "label", label, "subtitle", subtitle,
                "fieldLabels", fieldLabels, "fields", fields, "tones", JSONObject.of("status", approved ? "success" : "warning"),
                "tags", JSONObject.of("knowledgeTags", tags));
        if (matches && !terms.isEmpty()) {
            var highlights = new JSONObject();
            addHighlights(highlights, "label", label, terms);
            addHighlights(highlights, "subtitle", subtitle, terms);
            addHighlights(highlights, "knowledgeText", content, terms);
            addHighlights(highlights, "knowledgeTags", displayTags, terms);
            if (!highlights.isEmpty()) row.put("highlights", highlights);
        }
        return row;
    }

    private record Range(int start, int end) {}

    private static void addHighlights(JSONObject highlights, String field, String text, List<String> terms) {
        var ranges = new ArrayList<Range>();
        for (String term : terms) {
            for (int start = find(text, term, 0); start >= 0; start = find(text, term, start + term.length())) {
                ranges.add(new Range(start, start + term.length()));
            }
        }
        if (ranges.isEmpty()) return;

        ranges.sort(Comparator.comparingInt(Range::start).thenComparingInt(Range::end));
        var merged = new ArrayList<JSONObject>();
        for (var range : ranges) {
            if (!merged.isEmpty() && range.start() <= merged.getLast().getIntValue("end")) {
                var previous = merged.getLast();
                previous.put("end", Math.max(previous.getIntValue("end"), range.end()));
            } else {
                merged.add(JSONObject.of("start", range.start(), "end", range.end()));
            }
        }
        highlights.put(field, merged);
    }
}
