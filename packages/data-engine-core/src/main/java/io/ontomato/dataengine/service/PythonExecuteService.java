package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.function.FunctionFile;
import java.util.List;
import java.util.Map;

public interface PythonExecuteService {
    PythonExecuteResult execute(String sessionId,String code,int timeoutMinutes,String lang,
        PythonAuthority authority,JSONObject parameters,Map<String,String> inputFiles) throws Exception;

    default PythonExecuteResult executeFiles(String sessionId, List<FunctionFile> files, int timeoutMinutes,
        String lang, PythonAuthority authority, JSONObject parameters) throws Exception {
        throw new UnsupportedOperationException("executeFiles must be implemented");
    }
}
