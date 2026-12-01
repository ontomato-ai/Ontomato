package io.ontomato.dataengine.service;

import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.KnowledgeEntity;

import java.sql.Timestamp;
import java.util.List;
import java.util.Map;

public interface KnowledgeService {
	
    public String findKnowledge(String question, int pMaxResult, String domainId);

    /** Adds an entry and answers the id it is stored under (one the request named, or the one the store assigned). */
    public String addBussinessKnowledge(String knowledgeID, String knowledgeTitle, String bk,int status,List<String> listknowledgeTags, User user);

    public void editBussinessKnowledge(String knowledgeID, String knowledgeTitle, String bk,int status,List<String> listknowledgeTags, User user);

    /**
     * Validates and persists one business knowledge entry from a domain configuration package without
     * computing embeddings or writing audit logs. Participates in the caller's transaction.
     */
    KnowledgeEntity insertDomainConfig(KnowledgeEntity knowledge, String domainId,
                                       Timestamp modifyTime, String vector);

    public void delBussinessKnowledge(String knowledgeID, User user);

    public Map<String,KnowledgeEntity> getBussinessKnowledge(String domainId);

    /** Status in selection order; null denotes an entry absent from the domain. */
    List<Integer> approvalStatuses(String domainId, List<String> ids);

    int countBusinessKnowledge(String domainId);

    public String getBussinessKnowledgeMarkdown(String domainId);

}
