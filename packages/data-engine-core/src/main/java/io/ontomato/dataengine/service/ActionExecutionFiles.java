package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.Parameter;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.web.multipart.MultipartFile;

/**
 * Single owner of Action {@link Parameter#TYPE_FILE} upload limits, multipart mapping validation,
 * filename sanitization, and base64 workspace file injection under {@code _uploads/<param>/<name>}.
 */
public final class ActionExecutionFiles {
  private ActionExecutionFiles() {}

  /** Single-file upload limit owned by Action execution and exposed to panel staging and SDK pickers. */
  public static final long MAX_FILE_BYTES = 10L * 1024L * 1024L;

  /** Total uploaded bytes allowed in one Action execution or trial request. */
  public static final long MAX_TOTAL_UPLOAD_BYTES = 40L * 1024L * 1024L;

  /** Stable reason surfaced to agents when an Action declares {@code TYPE_FILE} parameters. */
  public static final String AGENT_UNAVAILABLE_REASON =
      "This action requires file upload parameters and must be run from an application panel by a user.";

  private static final int MAX_FILENAME_LENGTH = 180;

  /** One uploaded file encoded for the isolated runtime workspace under {@code _uploads/}. */
  public record UploadedFile(String path, String base64Content) {}

  /** Prepared business parameters and base64 runtime files for one execution or trial run. */
  public record Prepared(JSONObject params, List<UploadedFile> files) {}

  /**
   * Validates multipart uploads against {@code function}'s declared {@code TYPE_FILE} parameters,
   * rewrites uploaded parameter values to {@code { path, name, mime, size }}, refuses forged file
   * objects when no file was uploaded, and produces base64-encoded workspace files under {@code _uploads/}.
   */
  public static Prepared prepare(
      Function function,
      JSONObject rawParams,
      String fileMapJson,
      List<MultipartFile> uploads,
      String errorCode) {
    JSONObject params = rawParams == null ? new JSONObject() : new JSONObject(rawParams);
    Set<String> fileParamNames = new LinkedHashSet<>();
    if (function != null && function.getParameters() != null) {
      for (Parameter parameter : function.getParameters()) {
        if (parameter != null && Parameter.TYPE_FILE.equals(parameter.getType()) && parameter.getName() != null) {
          fileParamNames.add(parameter.getName());
        }
      }
    }

    Map<String, Integer> fileMap = parseFileMap(fileMapJson, errorCode);
    List<MultipartFile> uploadList = uploads == null ? List.of() : uploads;
    if (!uploadList.isEmpty() && fileMap.isEmpty()) {
      throw new OwnerRefusal(errorCode, "Uploaded files require a fileMap mapping parameter names to file indexes");
    }
    if (!fileMap.isEmpty() && uploadList.isEmpty()) {
      throw new OwnerRefusal(errorCode, "fileMap references missing uploaded files");
    }

    Set<Integer> usedIndexes = new HashSet<>();
    Set<String> usedPaths = new HashSet<>();
    Set<String> uploadedParams = new HashSet<>();
    List<UploadedFile> preparedFiles = new ArrayList<>(fileMap.size());
    long totalBytes = 0L;

    for (Map.Entry<String, Integer> entry : fileMap.entrySet()) {
      String paramName = entry.getKey();
      int idx = entry.getValue();
      if (!fileParamNames.contains(paramName)) {
        throw new OwnerRefusal(errorCode, "Parameter '" + paramName + "' is not a declared TYPE_FILE parameter");
      }
      if (idx < 0 || idx >= uploadList.size()) {
        throw new OwnerRefusal(errorCode, "fileMap index out of range for parameter '" + paramName + "': " + idx);
      }
      if (!usedIndexes.add(idx)) {
        throw new OwnerRefusal(errorCode, "Duplicate fileMap index: " + idx);
      }
      MultipartFile part = uploadList.get(idx);
      if (part == null || part.isEmpty()) {
        throw new OwnerRefusal(errorCode, "Uploaded file for parameter '" + paramName + "' cannot be empty");
      }
      if (part.getSize() > MAX_FILE_BYTES) {
        throw new OwnerRefusal(errorCode, "Uploaded file for parameter '" + paramName + "' exceeds the 10MB limit");
      }
      byte[] bytes;
      try {
        bytes = part.getBytes();
      } catch (IOException error) {
        throw new OwnerRefusal(errorCode, "Could not read uploaded file for parameter '" + paramName + "'");
      }
      if (bytes.length == 0) {
        throw new OwnerRefusal(errorCode, "Uploaded file for parameter '" + paramName + "' cannot be empty");
      }
      if (bytes.length > MAX_FILE_BYTES) {
        throw new OwnerRefusal(errorCode, "Uploaded file for parameter '" + paramName + "' exceeds the 10MB limit");
      }
      totalBytes += bytes.length;
      if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
        throw new OwnerRefusal(errorCode, "Total uploaded file size exceeds the 40MB limit");
      }

      String safeName = sanitizeFilename(part.getOriginalFilename());
      String safeParam = sanitizeParamDir(paramName);
      String workspacePath = FunctionPackage.UPLOADS_PREFIX + safeParam + "/" + safeName;
      int collision = 2;
      while (!usedPaths.add(workspacePath)) {
        workspacePath = FunctionPackage.UPLOADS_PREFIX + safeParam + "_" + collision++ + "/" + safeName;
      }

      String mime = part.getContentType();
      if (mime == null || mime.isBlank()) {
        mime = "application/octet-stream";
      }

      JSONObject metadata = new JSONObject();
      metadata.put("path", workspacePath);
      metadata.put("name", safeName);
      metadata.put("mime", mime);
      metadata.put("size", (long) bytes.length);
      params.put(paramName, metadata);
      preparedFiles.add(new UploadedFile(workspacePath, Base64.getEncoder().encodeToString(bytes)));
      uploadedParams.add(paramName);
    }

    for (String fileParam : fileParamNames) {
      if (!uploadedParams.contains(fileParam)) {
        if (params.get(fileParam) != null) {
          throw new OwnerRefusal(
              errorCode,
              "Parameter '" + fileParam + "' requires an uploaded file; file values cannot be supplied without an upload");
        }
        params.put(fileParam, null);
      }
    }

    return new Prepared(params, List.copyOf(preparedFiles));
  }

  /** Defense-in-depth guard ensuring direct callers cannot supply non-null {@code TYPE_FILE} values without uploads. */
  public static void verifyNoForgedFileParams(
      Function function, JSONObject params, List<UploadedFile> uploadedFiles, String errorCode) {
    if (function == null || function.getParameters() == null) return;
    Set<String> allowedPaths = new HashSet<>();
    if (uploadedFiles != null) {
      for (UploadedFile file : uploadedFiles) {
        if (file != null && file.path() != null) allowedPaths.add(file.path());
      }
    }
    for (Parameter parameter : function.getParameters()) {
      if (parameter == null || !Parameter.TYPE_FILE.equals(parameter.getType())) continue;
      Object value = params == null ? null : params.get(parameter.getName());
      if (value == null) continue;
      if (!(value instanceof Map<?, ?> map)
          || !(map.get("path") instanceof String path)
          || !path.startsWith(FunctionPackage.UPLOADS_PREFIX)
          || !allowedPaths.contains(path)) {
        throw new OwnerRefusal(
            errorCode,
            "Parameter '" + parameter.getName() + "' requires an uploaded file; file values cannot be forged");
      }
    }
  }

  private static Map<String, Integer> parseFileMap(String raw, String errorCode) {
    if (raw == null || raw.isBlank()) return Map.of();
    Object parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (RuntimeException error) {
      throw new OwnerRefusal(errorCode, "fileMap: expected a JSON object mapping parameter names to file indexes");
    }
    if (!(parsed instanceof Map<?, ?> map)) {
      throw new OwnerRefusal(errorCode, "fileMap: expected a JSON object mapping parameter names to file indexes");
    }
    Map<String, Integer> result = new LinkedHashMap<>();
    for (Map.Entry<?, ?> entry : map.entrySet()) {
      if (!(entry.getKey() instanceof String key) || key.isBlank()) {
        throw new OwnerRefusal(errorCode, "fileMap keys must be nonempty parameter names");
      }
      Object val = entry.getValue();
      if (!(val instanceof Number number)) {
        throw new OwnerRefusal(errorCode, "fileMap['" + key + "'] must be an integer file index");
      }
      double d = number.doubleValue();
      if (!Double.isFinite(d) || d != Math.rint(d) || d < 0 || d > Integer.MAX_VALUE) {
        throw new OwnerRefusal(errorCode, "fileMap['" + key + "'] must be a non-negative integer file index");
      }
      result.put(key, number.intValue());
    }
    return result;
  }

  public static String sanitizeFilename(String original) {
    if (original == null || original.isBlank()) return "upload.bin";
    String base = original;
    int slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
    if (slash >= 0) base = base.substring(slash + 1);
    StringBuilder clean = new StringBuilder(base.length());
    for (int i = 0; i < base.length(); i++) {
      char c = base.charAt(i);
      if (c < 0x20 || c == 0x7f || c == '/' || c == '\\' || c == ':') {
        clean.append('_');
      } else {
        clean.append(c);
      }
    }
    String text = clean.toString().trim();
    if (text.isEmpty() || ".".equals(text) || "..".equals(text)) {
      return "upload.bin";
    }
    while (text.contains("..")) {
      text = text.replace("..", "_");
    }
    if (text.replaceAll("[._]+", "").isEmpty()) {
      return "upload.bin";
    }
    if (text.length() > MAX_FILENAME_LENGTH) {
      int dot = text.lastIndexOf('.');
      if (dot > 0 && text.length() - dot <= 20) {
        String ext = text.substring(dot);
        text = text.substring(0, MAX_FILENAME_LENGTH - ext.length()) + ext;
      } else {
        text = text.substring(0, MAX_FILENAME_LENGTH);
      }
    }
    return text;
  }

  private static String sanitizeParamDir(String paramName) {
    if (paramName == null || paramName.isBlank()) return "param";
    StringBuilder clean = new StringBuilder(paramName.length());
    for (int i = 0; i < paramName.length(); i++) {
      char c = paramName.charAt(i);
      if ((c >= 'a' && c <= 'z')
          || (c >= 'A' && c <= 'Z')
          || (c >= '0' && c <= '9')
          || c == '_'
          || c == '-') {
        clean.append(c);
      } else {
        clean.append('_');
      }
    }
    String text = clean.toString();
    if (text.isEmpty() || ".".equals(text) || "..".equals(text)) return "param";
    return text;
  }
}
