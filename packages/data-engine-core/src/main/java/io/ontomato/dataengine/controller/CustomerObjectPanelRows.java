package io.ontomato.dataengine.controller;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONException;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter;
import io.ontomato.dataengine.service.OntologyModelException;
import io.ontomato.dataengine.service.OntologyModelService.AttributeOption;
import io.ontomato.dataengine.service.OntologyModelService.AttributeView;
import io.ontomato.dataengine.service.OwnerRefusal;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

final class CustomerObjectPanelRows {
    private static final Set<String> NUMERIC_TYPES = Set.of("int", "integer", "bigint", "long",
            "smallint", "tinyint", "float", "double", "decimal", "numeric", "number");
    private static final Set<String> ARRAY_TYPES = Set.of("array", "string[]", "list");
    private static final Pattern WHITESPACE = Pattern.compile("[\\s\\u00A0\\u3000]+");
    private static final int MAX_EXCERPT_LENGTH = 240;

    private final String className;
    private final List<AttributeView> attributes;
    private final Map<String, AttributeView> attributesByName;

    CustomerObjectPanelRows(String className, List<AttributeView> attributes) {
        this.className = className;
        this.attributes = attributes;
        this.attributesByName = new LinkedHashMap<>();
        attributes.forEach(attribute -> attributesByName.put(attribute.name(), attribute));
    }

    private String keyAttribute() {
        return attributes.stream().filter(AttributeView::primaryKey).findFirst().orElseThrow().name();
    }

    Map<String, Object> page(JSONObject answer, boolean includeDetailPaths) {
        if (!answer.getBooleanValue("success"))
            throw new OwnerRefusal(answer.getString("code"), answer.getString("message"));
        var raw = answer.getJSONArray("data");
        var readable = answer.getJSONArray("readable_fields");
        if (!raw.isEmpty() && !readable.contains(keyAttribute()))
            throw new OwnerRefusal("NO_READABLE_OBJECT_KEY", "The object's primary key is unreadable");

        var labels = new LinkedHashMap<String, String>();
        for (var attribute : attributes) {
            if (attribute.enable() && readable.contains(attribute.name())
                    && !ARRAY_TYPES.contains(attribute.type().toLowerCase(Locale.ROOT)))
                labels.put(attribute.name(), attribute.showName());
        }
        var rows = raw.toJavaList(JSONObject.class).stream().map(row -> {
            var result = record(row);
            result.put("fieldLabels", labels);
            if (includeDetailPaths)
                result.put("outputs", Map.of("detailPath", detailPath(className, (String) result.get("primaryKey"))));
            return result;
        }).toList();
        return Map.of("rows", rows, "fieldLabels", labels, "total", answer.getLongValue("total_count"));
    }

    Map<String, Object> record(String primaryKey, JSONObject answer) {
        if (!answer.getBooleanValue("success")) {
            String message = answer.getString("message");
            throw switch (answer.getString("code")) {
                case "DATA_PERMISSION_DENIED" -> new OntologyModelException(403, "CUSTOMER_DATA_PERMISSION", message, Map.of());
                case "OBJECT_NOT_FOUND" -> new OwnerRefusal("OBJECT_NOT_FOUND", message);
                case "QUERY_FAILED" -> new OwnerRefusal("CUSTOMER_OBJECT_READ_FAILED", message);
                default -> new IllegalArgumentException("Unrecognized customer object answer: " + answer.getString("code"));
            };
        }
        // The data service omits a column named id. The requested key is authoritative.
        var row = new JSONObject(answer.getJSONObject("data").getJSONObject("data"));
        row.put(keyAttribute(), primaryKey);
        return record(row);
    }

    private Map<String, Object> record(JSONObject row) {
        var identity = reference(row);
        var fields = new LinkedHashMap<String, Object>();
        var labels = new LinkedHashMap<String, String>();
        var tones = new LinkedHashMap<String, String>();
        var valueLabels = new LinkedHashMap<String, String>();
        row.forEach((name, value) -> {
            var attribute = attributesByName.get(name);
            fields.put(name, fieldValue(attribute, value));
            labels.put(name, attribute == null ? name : attribute.showName());
            if (attribute != null && value != null) {
                var option = option(attribute, value);
                if (option != null) {
                    valueLabels.put(name, option.label());
                    if (option.tone() != null) tones.put(name, option.tone());
                }
            }
        });
        var result = new LinkedHashMap<String, Object>();
        result.put("className", className);
        result.put("primaryKey", identity.primaryKey());
        result.put("label", identity.label());
        result.put("fields", fields);
        result.put("fieldLabels", labels);
        if (!tones.isEmpty()) result.put("tones", tones);
        if (!valueLabels.isEmpty()) result.put("valueLabels", valueLabels);
        return result;
    }

    record Reference(String primaryKey, String label) {}

    Reference reference(JSONObject row) {
        String key = displayText(row.get(keyAttribute()));
        var businessKeys = attributes.stream().filter(attribute -> attribute.enable() && attribute.businessKey())
                .map(attribute -> displayText(row.get(attribute.name()))).toList();
        return new Reference(key, businessKeys.stream().anyMatch(value -> !value.isEmpty())
                ? businessKeys.stream().collect(Collectors.joining(" / ")) : key);
    }

    private static AttributeOption option(AttributeView attribute, Object raw) {
        if (attribute.options().isEmpty()) return null;
        if (NUMERIC_TYPES.contains(attribute.type().trim().toLowerCase(Locale.ROOT))) {
            double value;
            if (raw instanceof Number number) value = number.doubleValue();
            else if (raw instanceof String text && !text.isBlank()) {
                try {
                    value = optionNumber(text.trim());
                } catch (NumberFormatException malformedStoredValue) {
                    return null;
                }
            } else return null;
            if (!Double.isFinite(value)) return null;
            return attribute.options().stream().filter(choice -> choice.value() instanceof Number number
                    && number.doubleValue() == value).findFirst().orElse(null);
        }
        return raw instanceof String ? attribute.options().stream()
                .filter(choice -> raw.equals(choice.value())).findFirst().orElse(null) : null;
    }

    private static double optionNumber(String text) {
        if (text.length() > 2 && text.charAt(0) == '0') {
            int base = switch (Character.toLowerCase(text.charAt(1))) {
                case 'x' -> 16;
                case 'o' -> 8;
                case 'b' -> 2;
                default -> 0;
            };
            if (base != 0) return new BigInteger(text.substring(2), base).doubleValue();
        }
        return new BigDecimal(text).doubleValue();
    }

    private static Object fieldValue(AttributeView attribute, Object value) {
        if (attribute != null && attribute.type() != null && "vector".equalsIgnoreCase(attribute.type().trim())) {
            var files = vectorFilesValue(value);
            if (files != null) return files;
        }
        return displayText(value);
    }

    private static Map<String, Object> vectorFilesValue(Object value) {
        List<?> entries;
        if (value instanceof List<?> list) {
            entries = list;
        } else if (value instanceof String text) {
            String trimmed = text.trim();
            if (!trimmed.startsWith("[")) return null;
            Object parsed;
            try {
                parsed = JSON.parse(trimmed);
            } catch (JSONException malformed) {
                return null;
            }
            if (!(parsed instanceof List<?> list)) return null;
            entries = list;
        } else {
            return null;
        }
        if (entries.isEmpty()) return null;

        var files = new ArrayList<Map<String, Object>>(entries.size());
        for (Object item : entries) {
            if (!(item instanceof Map<?, ?> map)) return null;
            Object rawPath = map.get("path");
            if (!(rawPath instanceof String path) || path.isBlank()) return null;
            Object rawName = map.get("name");
            if (rawName != null && !(rawName instanceof String)) return null;
            Object rawText = map.get("text");
            if (rawText != null && !(rawText instanceof String)) return null;

            var file = new LinkedHashMap<String, Object>();
            if (rawName instanceof String name) {
                String normalized = name.trim();
                if (!normalized.isEmpty()) file.put("name", normalized);
            }
            file.put("url", path.trim());
            if (rawText instanceof String text) {
                String excerpt = excerpt(text);
                if (excerpt != null) file.put("excerpt", excerpt);
            }
            files.add(file);
        }
        var result = new LinkedHashMap<String, Object>();
        result.put("kind", "files");
        result.put("files", files);
        return result;
    }

    private static String excerpt(String raw) {
        String collapsed = WHITESPACE.matcher(raw).replaceAll(" ").trim();
        if (collapsed.isEmpty()) return null;
        if (collapsed.length() <= MAX_EXCERPT_LENGTH) return collapsed;
        int end = MAX_EXCERPT_LENGTH;
        if (Character.isHighSurrogate(collapsed.charAt(end - 1))) {
            end--;
        }
        return collapsed.substring(0, end);
    }

    private static String displayText(Object value) {
        if (value == null) return "";
        if (value instanceof Number number) {
            double numeric = number.doubleValue();
            if (!Double.isFinite(numeric)) return Double.toString(numeric);
            var decimal = BigDecimal.valueOf(numeric).stripTrailingZeros();
            int exponent = decimal.precision() - decimal.scale() - 1;
            return exponent >= 21 || exponent <= -7 ? decimal.toString().replace('E', 'e') : decimal.toPlainString();
        }
        if (value instanceof Map<?, ?> || value instanceof List<?>)
            return JSON.toJSONString(value, JSONWriter.Feature.WriteMapNullValue);
        return value.toString();
    }

    static String detailPath(String className, String primaryKey) {
        // Match the panel address format so the route and Vue Router fullPath compare equal.
        return "/browser/views?selected=" + URLEncoder.encode(className + "~" + primaryKey, StandardCharsets.UTF_8)
                .replace("%3A", ":").replace("%7E", "~");
    }
}
