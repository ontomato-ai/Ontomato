package io.ontomato.dataengine.config;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.context.annotation.Configuration;

@Configuration
@ConfigurationProperties(prefix = "ontomato.data-engine")
public class DataRagConfig {

	private String serviceId;

	private String nodeId;

//    /** Metadata storage location */
//    private String metaNameSpace = "datarag";

    // Minimum similarity score when the vector cache looks up similar questions

    // Maximum number of cached results returned when the vector cache looks up similar questions

    private String cardBaseUrl;

    // Maximum number of business knowledge results returned when the vector business knowledge base looks up similar questions
    private int knowledgeMaxResult;

    private Long dslCookerTimeout = 5 * 60 * 1000L;

    private String dataAdapter;
    
    private String productionEnvUrl;
    
    private String productionEnvUser;
    
    private String productionEnvPwd;
    
    public String getProductionEnvUrl() {
		return productionEnvUrl;
	}

	public void setProductionEnvUrl(String productionEnvUrl) {
		this.productionEnvUrl = productionEnvUrl;
	}

	public String getProductionEnvUser() {
		return productionEnvUser;
	}

	public void setProductionEnvUser(String productionEnvUser) {
		this.productionEnvUser = productionEnvUser;
	}

	public String getProductionEnvPwd() {
		return productionEnvPwd;
	}

	public void setProductionEnvPwd(String productionEnvPwd) {
		this.productionEnvPwd = productionEnvPwd;
	}

	public String getDataAdapter() {
		return dataAdapter;
	}

	public void setDataAdapter(String dataAdapter) {
		this.dataAdapter = dataAdapter;
	}

	public Long getDslCookerTimeout() {
		return dslCookerTimeout;
	}

	public void setDslCookerTimeout(Long dslCookerTimeout) {
		this.dslCookerTimeout = dslCookerTimeout;
	}

	private String[] dslMightTimeFormats;

	@Value("${ontomato.m3.timeConditionZone:}")
	private String m3TimeConditionZone;

    public String[] getDslMightTimeFormats() {
		return dslMightTimeFormats;
	}

	public void setDslMightTimeFormats(String[] dslMightTimeFormats) {
		this.dslMightTimeFormats = dslMightTimeFormats;
	}

	public String getM3TimeConditionZone() {
		return m3TimeConditionZone;
	}

	public void setM3TimeConditionZone(String m3TimeConditionZone) {
		this.m3TimeConditionZone = m3TimeConditionZone;
	}

    public String getCardBaseUrl() {
        return cardBaseUrl;
    }

    public void setCardBaseUrl(String cardBaseUrl) {
        this.cardBaseUrl = cardBaseUrl;
    }

    public int getKnowledgeMaxResult() {
        return knowledgeMaxResult;
    }

    public void setKnowledgeMaxResult(int knowledgeMaxResult) {
        this.knowledgeMaxResult = knowledgeMaxResult;
    }

    public String getServiceId() {
		return serviceId;
	}

	public void setServiceId(String serviceId) {
		this.serviceId = serviceId;
	}

	public String getNodeId() {
		return nodeId;
	}

	public void setNodeId(String nodeId) {
		this.nodeId = nodeId;
	}

}
