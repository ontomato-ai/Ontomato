package io.ontomato.dataengine.bean;

public class VectorResource {

	private String id;
	private String path;
	private String content;
	private String className;
	private String attrName;
	private String objectId;
	private String name;

	/** Normalize an original filename to its trimmed basename, or {@code null} when absent/blank. */
	public static String normalizeName(String raw) {
		if (raw == null) {
			return null;
		}
		String trimmed = raw.trim();
		int slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
		String base = slash >= 0 ? trimmed.substring(slash + 1).trim() : trimmed;
		return base.isEmpty() ? null : base;
	}
	
	public String getId() {
		return id;
	}
	public void setId(String id) {
		this.id = id;
	}
	public String getPath() {
		return path;
	}
	public void setPath(String path) {
		this.path = path;
	}
	public String getContent() {
		return content;
	}
	public void setContent(String content) {
		this.content = content;
	}
	public String getClassName() {
		return className;
	}
	public void setClassName(String className) {
		this.className = className;
	}
	public String getAttrName() {
		return attrName;
	}
	public void setAttrName(String attrName) {
		this.attrName = attrName;
	}
	public String getObjectId() {
		return objectId;
	}
	public void setObjectId(String objectId) {
		this.objectId = objectId;
	}
	public String getName() {
		return name;
	}
	public void setName(String name) {
		this.name = name;
	}
	
}
