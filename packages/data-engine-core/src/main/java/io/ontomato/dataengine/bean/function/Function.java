package io.ontomato.dataengine.bean.function;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.action.BusinessMeaning;
import io.ontomato.dataengine.service.FunctionPackage;

import java.util.List;
import java.util.Map;

import lombok.Data;

@Data
public class Function {
	
	public static final String OPERATION_READ = "OPERATION_READ";
	public static final String OPERATION_WRITE = "OPERATION_WRITE";
	public static final String OPERATION_PRODUCT = "OPERATION_PRODUCT";
	
	public static final String ORIGIN_SYSTEM = "SYSTEM";
	public static final String ORIGIN_USER = "USER";

	public static final int EXPLANATION_VERSION = 2;

	private String id;
	private String name;
	private String origin;
	private String description;
	private String operation;
	private List<Parameter> parameters;
	private ReturnDef returnDef;
	private List<FunctionFile> files;
	private JSONArray codeSegments;
	private BusinessMeaning businessMeaning;
	private String codeHash;
	private Integer explanationVersion;
	// Transitional fields kept only until Wave 1 integration cutover removes legacy callers.
	private String code;
	private JSONObject queryPackage;
	private JSONObject sourceArtifact;

    public static Function fromAsset(JSONObject asset) {
        if (!(asset.get("function") instanceof Map<?, ?>))
            throw new IllegalArgumentException("function: expected an embedded Function object; supply its definition");
        return fromInput(asset.getJSONObject("function"));
    }

    /** Parse an externally authored Function before bean conversion can coerce its field types. */
    public static Function fromInput(JSONObject input) {
        for (String field : List.of("operation", "name", "code", "logic"))
            if (input.get(field) != null && !(input.get(field) instanceof String))
                throw new IllegalArgumentException("Function." + field + ": expected a string; supply text");
        if (input.get("queryPackage") != null && !(input.get("queryPackage") instanceof Map<?, ?>))
            throw new IllegalArgumentException("Function.queryPackage: expected an object; supply the package manifest and files");
        if(input.get("sourceArtifact")!=null)throw new IllegalArgumentException("Product Function artifacts are registered by the publication service");
        List<FunctionFile> parsedFiles = FunctionPackage.parseFilesInput(input.get("files"));
        Object parameters = input.get("parameters");
        if (parameters != null) {
            if (!(parameters instanceof List<?> list))
                throw new IllegalArgumentException("Function.parameters: expected an array of parameter definitions");
            for (int i = 0; i < list.size(); i++) {
                if (!(list.get(i) instanceof Map<?, ?> definition))
                    throw new IllegalArgumentException("Function.parameters[" + i + "]: expected a parameter definition object");
                for (String field : List.of("name", "type", "description"))
                    if (definition.get(field) != null && !(definition.get(field) instanceof String))
                        throw new IllegalArgumentException("Function.parameters[" + i + "]." + field + ": expected a string");
            }
        }
        Function function = input.to(Function.class);
        if (parsedFiles != null) function.setFiles(parsedFiles);
        function.setCreatedBy(null);
        function.setPublished(true);
        return function;
    }

	public List<Parameter> getParameters() {
		return queryPackage == null ? parameters : queryPackage.getJSONObject("manifest")
			.getJSONArray("parameterDefs").toJavaList(Parameter.class);
	}
	private String logic;
	private Long createTimestamp;
	private Long modifyTimestamp;
	private String domainId;
	private String createdBy;
	private boolean published = true;
	
}
