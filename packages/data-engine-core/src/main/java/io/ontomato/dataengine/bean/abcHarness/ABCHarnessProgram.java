package io.ontomato.dataengine.bean.abcHarness;

import io.ontomato.dataengine.bean.function.FunctionFile;
import java.util.List;

import lombok.Data;

@Data
public class ABCHarnessProgram {

	private String question;
	private List<FunctionFile> files;
	private com.alibaba.fastjson2.JSONObject parameterValues;
	private List<ABCHarnessProgramOutKeyRef> outKeyRefs;
	private com.alibaba.fastjson2.JSONObject sourceAnalysis;
	
}
