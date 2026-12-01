package io.ontomato.dataengine.bean.function;

import java.util.List;
import java.util.Set;

import lombok.Data;

@Data
public class Parameter {

	public static final String TYPE_STRING = "TYPE_STRING";
	public static final String TYPE_NUMBER = "TYPE_NUMBER";
	public static final String TYPE_TIME = "TYPE_TIME";
	public static final String TYPE_STRING_ARRAY = "TYPE_STRING_ARRAY";
	public static final String TYPE_NUMBER_ARRAY = "TYPE_NUMBER_ARRAY";
	public static final String TYPE_TIME_ARRAY = "TYPE_TIME_ARRAY";
	public static final String TYPE_ONTOOBJ = "TYPE_ONTOOBJ";
	public static final String TYPE_DATASET = "TYPE_DATASET";
	public static final String TYPE_FILE = "TYPE_FILE";

    public static final Set<String> TYPES = Set.of(
        TYPE_STRING, TYPE_NUMBER, TYPE_TIME, TYPE_STRING_ARRAY, TYPE_NUMBER_ARRAY,
        TYPE_TIME_ARRAY, TYPE_ONTOOBJ, TYPE_DATASET, TYPE_FILE);

    public static boolean hasFileParameter(List<Parameter> parameters) {
        if (parameters == null) return false;
        for (Parameter parameter : parameters) {
            if (parameter != null && TYPE_FILE.equals(parameter.getType())) return true;
        }
        return false;
    }
	
	private String name;
	private String type;
	private String description;
	private Object sample;
	private Object value;
	private List<String> classNames;
	
}
