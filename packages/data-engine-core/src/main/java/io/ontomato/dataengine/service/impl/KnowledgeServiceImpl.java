package io.ontomato.dataengine.service.impl;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.AuditLog;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.AuditLogDao;
import io.ontomato.dataengine.dao.KnowledgeDao;
import io.ontomato.dataengine.dao.KnowledgeEntity;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.KnowledgeService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.UntitledKnowledgeTitlePrefix;
import java.sql.Timestamp;
import java.util.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

@Service
public class KnowledgeServiceImpl implements KnowledgeService {

  private static final int CREATOR_SYSTEM = 0;
  private static final int CREATOR_USER = 1;
  private static final int STATUS_PENDING = 0;
  private static final int STATUS_APPROVED = 1;

  @Autowired private BusinessConfigService businessConfigService;

  @Autowired private LangService langService;

  @Autowired private KnowledgeDao knowledgeDao;

  @Autowired private AuditLogDao auditLogDao;

  private final UntitledKnowledgeTitlePrefix untitledKnowledgeTitlePrefix;

    public KnowledgeServiceImpl(UntitledKnowledgeTitlePrefix untitledKnowledgeTitlePrefix) {
        this.untitledKnowledgeTitlePrefix = untitledKnowledgeTitlePrefix;
    }


  @Override
    public String findKnowledge(String question, int pMaxResult, String domainId) {

        int maxResult = businessConfigService.get(domainId).getKnowledgeMaxResult() ;
        if(pMaxResult > 0){
            maxResult = pMaxResult;
        }
        StringBuffer sbKnowledge = new StringBuffer();
        List<KnowledgeEntity> listKnowledgeEntity =  knowledgeDao.findKnowledge(question, maxResult, domainId);
        sbKnowledge.append("### **Business knowledge**\n");
        for (int i = 0; i < listKnowledgeEntity.size(); i++) {
            sbKnowledge.append((i + 1) + ".  " + listKnowledgeEntity.get(i).getKnowledgeText() + "\n");
        }
        sbKnowledge.append("\n");
        return sbKnowledge.toString();
    }

  @Override
    public String addBussinessKnowledge(String knowledgeID, String knowledgeTitle, String bk,int status,List<String> listknowledgeTags, User user) {
        String domainId = user.getDomainId();
        KnowledgeEntity knowledgeEntity = new KnowledgeEntity();
        String knowledgeid = knowledgeID == null || "".equals(knowledgeID.trim()) ? ("knowledge_" + UUID.randomUUID().toString()) : knowledgeID.trim();
        knowledgeEntity.setKnowledgeID(knowledgeid);
        knowledgeEntity.setModifyTime(new Date());
        if(knowledgeTitle == null || knowledgeTitle.isEmpty()){
            knowledgeEntity.setKnowledgeTitle(untitledKnowledgeTitlePrefix.prefix() + knowledgeid);
        } else {
            knowledgeEntity.setKnowledgeTitle(knowledgeTitle);
        }

        knowledgeEntity.setKnowledgeText(bk);
        knowledgeEntity.setCreatorType(CREATOR_SYSTEM);
        knowledgeEntity.setStatus(status);
        knowledgeEntity.setKnowledgeTags(listknowledgeTags == null ? List.of() : listknowledgeTags);

        validateStored(knowledgeEntity, domainId);

        knowledgeDao.insertKnowledge(knowledgeEntity.getKnowledgeID(),
                domainId,
                knowledgeEntity.getKnowledgeTitle(),
                knowledgeEntity.getKnowledgeText(),
                knowledgeEntity.getKnowledgeTags(),
                knowledgeEntity.getCreatorType(),
                knowledgeEntity.getStatus(),
                knowledgeEntity.getModifyTime());

        writeAuditLog(AuditLog.OPERATION_ADD, "AuditLog.businessKnowledge.add", knowledgeEntity, user);
        return knowledgeEntity.getKnowledgeID();
    }

  @Override
    public void delBussinessKnowledge(String knowledgeID, User user) {
        knowledgeDao.deleteKnowledge(knowledgeID, user.getDomainId());
        
        if (user != null) {
        	AuditLog auditLog = new AuditLog();
            auditLog.setId(UUID.randomUUID().toString());
            auditLog.setBussiness(AuditLog.BUSSINESS_BKNOWLEDGE);
            auditLog.setByAi(false);
            auditLog.setUserId(user.getId());
            auditLog.setUserName(user.getUserName());
            auditLog.setOperation(AuditLog.OPERATION_DEL);
            BusinessConfig businessConfig = businessConfigService.get(user.getDomainId());
    		String sysLang = businessConfig.getLang();
            auditLog.setDescription(langService.get(sysLang, "AuditLog.businessKnowledge.del") + ": " + knowledgeID);
            auditLog.setParamter(knowledgeID);
            auditLog.setOperateTime(System.currentTimeMillis());
            auditLogDao.save(auditLog, user.getDomainId());
        }
    }

  @Override
    public void editBussinessKnowledge(String knowledgeID, String knowledgeTitle, String bk,int status,List<String> listknowledgeTags, User user) {
        String domainId = user.getDomainId();
        KnowledgeEntity knowledgeEntity = new KnowledgeEntity();
        knowledgeEntity.setKnowledgeID(knowledgeID);
        knowledgeEntity.setKnowledgeTitle(knowledgeTitle);
        knowledgeEntity.setKnowledgeText(bk);
        knowledgeEntity.setStatus(status);
        knowledgeEntity.setCreatorType(CREATOR_USER); // User edit
        knowledgeEntity.setModifyTime(new Date());
        knowledgeEntity.setKnowledgeTags(listknowledgeTags == null ? List.of() : listknowledgeTags);

        validateStored(knowledgeEntity, domainId);
        knowledgeDao.requireKnowledgeInDomain(knowledgeID, domainId);

        knowledgeDao.insertKnowledge(knowledgeEntity.getKnowledgeID(),
                domainId,
                knowledgeEntity.getKnowledgeTitle(),
                knowledgeEntity.getKnowledgeText(),
                knowledgeEntity.getKnowledgeTags(),
                knowledgeEntity.getCreatorType(),
                knowledgeEntity.getStatus(),
                knowledgeEntity.getModifyTime());

        writeAuditLog(AuditLog.OPERATION_UPD, "AuditLog.businessKnowledge.upd", knowledgeEntity, user);
    }

  @Override
    public KnowledgeEntity insertDomainConfig(KnowledgeEntity knowledge, String domainId,
                                              Timestamp modifyTime, String vector) {
        validateStored(knowledge, domainId);
        if (knowledgeDao.exists(knowledge.getKnowledgeID())) {
            throw new OwnerRefusal("KNOWLEDGE_ID_IN_USE",
                    "knowledge_id '" + knowledge.getKnowledgeID() + "' is already in use");
        }
        knowledgeDao.insertDomainConfig(
                knowledge.getKnowledgeID(),
                domainId,
                knowledge.getKnowledgeTitle(),
                knowledge.getKnowledgeText(),
                knowledge.getKnowledgeTags(),
                knowledge.getCreatorType(),
                knowledge.getStatus(),
                modifyTime,
                vector);
        return knowledge;
    }

    /** Validates the persisted-row invariants shared by normal saves and domain configuration import. */
    private static void validateStored(KnowledgeEntity entry, String domainId) {
        if (entry == null) {
            throw new OwnerRefusal("KNOWLEDGE_INVALID", "knowledge: required");
        }
        if (domainId == null || domainId.isBlank()) {
            throw new OwnerRefusal("KNOWLEDGE_DOMAIN_INVALID", "domain_id: required");
        }
        if (entry.getKnowledgeID() == null || entry.getKnowledgeID().isBlank()) {
            throw new OwnerRefusal("KNOWLEDGE_ID_INVALID", "knowledge_id: required");
        }
        if (entry.getKnowledgeTitle() == null) {
            throw new OwnerRefusal("KNOWLEDGE_TITLE_INVALID", "knowledge_title: required");
        }
        if (entry.getKnowledgeText() == null || entry.getKnowledgeText().isBlank()) {
            throw new OwnerRefusal("KNOWLEDGE_TEXT_REQUIRED", "knowledge_text: required");
        }
        List<String> tags = entry.getKnowledgeTags();
        if (tags == null) {
            throw new OwnerRefusal("KNOWLEDGE_TAGS_INVALID", "knowledge_tags: expected list of non-null strings");
        }
        for (int i = 0; i < tags.size(); i++) {
            if (tags.get(i) == null) {
                throw new OwnerRefusal("KNOWLEDGE_TAGS_INVALID",
                        "knowledge_tags[" + i + "]: expected non-null string");
            }
        }
        int creatorType = entry.getCreatorType();
        if (creatorType != CREATOR_SYSTEM && creatorType != CREATOR_USER) {
            throw new OwnerRefusal("KNOWLEDGE_CREATOR_TYPE_INVALID",
                    "creator_type: expected 0 or 1, got " + creatorType);
        }
        int status = entry.getStatus();
        if (status != STATUS_PENDING && status != STATUS_APPROVED) {
            throw new OwnerRefusal("KNOWLEDGE_STATUS_INVALID",
                    "status: expected 0 or 1, got " + status);
        }
    }

    private void writeAuditLog(String operation, String messageKey, KnowledgeEntity knowledgeEntity, User user) {
        AuditLog auditLog = new AuditLog();
        auditLog.setId(UUID.randomUUID().toString());
        auditLog.setBussiness(AuditLog.BUSSINESS_BKNOWLEDGE);
        auditLog.setByAi(false);
        auditLog.setUserId(user.getId());
        auditLog.setUserName(user.getUserName());
        auditLog.setOperation(operation);
        BusinessConfig businessConfig = businessConfigService.get(user.getDomainId());
        String sysLang = businessConfig.getLang();
        auditLog.setDescription(langService.get(sysLang, messageKey) + ": " + knowledgeEntity.getKnowledgeTitle());
        auditLog.setParamter(JSONObject.toJSONString(knowledgeEntity));
        auditLog.setOperateTime(System.currentTimeMillis());
        auditLogDao.save(auditLog, user.getDomainId());
    }

  @Override
    public Map<String,KnowledgeEntity> getBussinessKnowledge(String domainId) {

        List<KnowledgeEntity> knowledgeEntityList = knowledgeDao.getAllKnowledge(domainId);
        Map<String,KnowledgeEntity> bussinessKnowledges = new HashMap<>();
        for(KnowledgeEntity knowledgeEntity : knowledgeEntityList){
            bussinessKnowledges.put(knowledgeEntity.getKnowledgeID(), knowledgeEntity);
        }

        return bussinessKnowledges;
    }

    @Override
    public int countBusinessKnowledge(String domainId) {
        return knowledgeDao.countDomainRows(domainId);
    }

    @Override
    public List<Integer> approvalStatuses(String domainId, List<String> ids) {
        return knowledgeDao.approvalStatuses(domainId, ids);
    }

  @Override
    public String getBussinessKnowledgeMarkdown(String domainId){
        List<KnowledgeEntity> knowledgeEntityList = knowledgeDao.getAllKnowledge(domainId);
        StringBuffer sbBussinessKnowledge = new StringBuffer();

        if(knowledgeEntityList!=null && knowledgeEntityList.size()>0){
            sbBussinessKnowledge.append("## **Business knowledge**\n");
            for (int i=0;i<knowledgeEntityList.size();i++) {
                KnowledgeEntity knowledgeEntity = knowledgeEntityList.get(i);
                sbBussinessKnowledge.append((i + 1) + ".  " + knowledgeEntity.getKnowledgeText() + "\n");
            }
            sbBussinessKnowledge.append("\n");
        }

        return sbBussinessKnowledge.toString();
    }
}
