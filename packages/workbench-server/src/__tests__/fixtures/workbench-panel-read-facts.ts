import { panelAddress } from "@ontomato/contracts/panel-host";
import { ACTION, APPLICATION, ATTRIBUTE, METRIC_VIEW, OBJECT_TYPE, PRODUCT_PANEL, PRODUCT_PROJECTION, RELATIONSHIP, USER } from "@ontomato/contracts/platform-object-types";
import { HttpError } from "../../utils/errors";
import { ownerData, type PanelFixtureRead } from "./workbench-panel-reads-owner";

export const modelOwnerRead: PanelFixtureRead = async ({ type, name, parameters }, owner) => {
  const className = typeof parameters.className === "string" ? { className: parameters.className } : undefined;
  if (type === RELATIONSHIP && name === "list") {
    const [views, labels] = await Promise.all([
      owner.get("/ontology/model/relationships", className),
      owner.get("/ontology/model/field-labels"),
    ]);
    return views.map((view: {
      relationship: string; fromclass: string; toclass: string; desc: string; fromField: string; toField: string;
      fromShowName?: string; toShowName?: string;
    }) => {
      const { fromclass, toclass, desc, fromField, toField } = view;
      const fromclassLabel = view.fromShowName || fromclass;
      const toclassLabel = view.toShowName || toclass;
      const reference = (primaryKey: string, label: string) => ({ kind: "reference", className: OBJECT_TYPE, primaryKey, label });
      const fields = {
        fromclass, toclass, desc, fromField, toField, fromclassLabel, toclassLabel,
        fromObject: reference(fromclass, fromclassLabel), toObject: reference(toclass, toclassLabel),
      };
      const fieldLabels = {
        fromclass: labels.relationship.fromclass, toclass: labels.relationship.toclass,
        desc: labels.relationship.desc, fromField: labels.relationship.fromField, toField: labels.relationship.toField,
        fromclassLabel: labels.relationship.fromclass, toclassLabel: labels.relationship.toclass,
        fromObject: labels.relationship.fromclass, toObject: labels.relationship.toclass,
      };
      return {
        primaryKey: view.relationship, label: desc || view.relationship,
        subtitle: `${fromclassLabel} → ${toclassLabel}`, fields, fieldLabels,
      };
    });
  }
  const routes = {
    [OBJECT_TYPE]: { list: "object-types", record: "object-type", key: "className", labels: "objectType" },
    [ATTRIBUTE]: { list: "attributes", record: "attribute", key: "name", labels: "attribute" },
    [RELATIONSHIP]: { list: "relationships", record: "relationship", key: "relationship", labels: "relationship" },
  } as const;
  const route = routes[type as keyof typeof routes];
  if (!route) return;
  if ((name === "options" || name === "resolve") && type === OBJECT_TYPE) {
    const views = await owner.get("/ontology/model/object-types") as { className: string; showName: string; classDesc: string }[];
    const options = views.map(({ className, showName, classDesc }) => ({
      primaryKey: className, value: className,
      label: showName && showName !== className ? `${showName} (${className})` : className,
      ...(classDesc && { description: classDesc }),
    }));
    if (name === "options") return { options };
    return { options: (parameters.values as unknown[]).map(value => {
      const key = String(value);
      return options.find(option => option.value === key) ?? {
        primaryKey: key, value: key, label: key, unavailable: { reason: "This object type no longer exists." },
      };
    }) };
  }
  if (name === "list" || name === "record") {
    const [raw, labels] = await Promise.all([
      name === "list" ? owner.get(`/ontology/model/${route.list}`, className)
        : owner.get(`/ontology/model/${route.record}`, { [route.key]: String(parameters.primaryKey) }),
      owner.get("/ontology/model/field-labels"),
    ]);
    if (type === OBJECT_TYPE) {
      const rows = name === "list" ? raw : [raw];
      const records = rows.map((view: {
        className: string; showName: string; classDesc: string;
        primaryKey: { status: string; name?: string; showName?: string; count: number };
        attributeCount: number; businessKeyCount: number; relationshipCount: number; searchableAttributes?: string[];
      }) => {
        const { className, showName, classDesc, attributeCount, businessKeyCount, relationshipCount, primaryKey: key } = view;
        const fields = { className, showName, classDesc, attributeCount: String(attributeCount),
          businessKeyCount: String(businessKeyCount), relationshipCount: String(relationshipCount),
          primaryKey: key.status, primaryKeyCount: String(key.count), ...(key.name && { primaryKeyName: key.name }),
          ...(view.searchableAttributes?.length && { searchableAttributes: view.searchableAttributes }) };
        return {
          primaryKey: className, label: showName || className, fields,
          fieldLabels: Object.fromEntries(Object.entries(labels.objectType).filter(([field]) => field in fields)),
          tones: { primaryKey: key.status === "ok" ? "success" : key.status === "multiple" ? "danger" : "warning" },
          outputs: { className, primaryKeyStatus: key.status, primaryKeyCount: key.count,
            primaryKeyName: key.name ?? "", primaryKeyShowName: key.showName ?? key.name ?? "",
            attributeCount, businessKeyCount, relationshipCount,
            ...(name === "record" && { modelingPath: panelAddress("/ontology/visual-modeling", { selectedNode: className, back: "playground" }) }) },
        };
      });
      return name === "list" ? records : records[0];
    }
    const facts = { [name === "list" ? "views" : "view"]: raw, fieldLabels: labels[route.labels] };
    if (type !== ATTRIBUTE) return facts;
    const views = await owner.get("/ontology/model/object-types") as { className: string; showName?: string }[];
    const classLabels = Object.fromEntries(views.map(view => [view.className, view.showName || view.className]));
    if (name === "record") return { ...facts, classLabels };
    return (raw as {
      className: string; name: string; showName: string; type: string; attrDesc: string;
      enable: boolean; businessKey: boolean; primaryKey: boolean;
    }[]).map(view => {
      const ownerLabel = classLabels[view.className] ?? view.className;
      const fields = {
        className: view.className,
        classNameLabel: ownerLabel,
        ownerObject: { kind: "reference", className: OBJECT_TYPE, primaryKey: view.className, label: ownerLabel },
        name: view.name,
        type: view.type,
        attrDesc: view.attrDesc,
        enable: String(view.enable),
        businessKey: String(view.businessKey),
        primaryKey: String(view.primaryKey),
      };
      const fieldLabels = Object.fromEntries(Object.entries(labels.attribute as Record<string, string>)
        .filter(([field]) => field in fields)) as Record<string, string>;
      if (fieldLabels.className) {
        fieldLabels.ownerObject = fieldLabels.className;
        fieldLabels.classNameLabel = fieldLabels.className;
      }
      return {
        primaryKey: JSON.stringify([view.className, view.name]),
        label: view.showName || view.name,
        fields,
        fieldLabels,
        tones: {
          primaryKey: view.primaryKey ? "success" : "default",
          businessKey: view.businessKey ? "info" : "default",
          enable: view.enable ? "success" : "warning",
        },
        outputs: { isPrimaryKey: view.primaryKey, className: view.className },
      };
    });
  }
  if (name === "createForm" || name === "form" || name === "inlineForm") {
    const form = await owner.post(`/ontology/model/${route.record}/form${name === "inlineForm" ? "?mode=inline" : ""}`, {
      target: name === "createForm" ? { kind: "draft" } : { kind: "object", objectType: type, primaryKey: parameters.primaryKey },
      values: parameters.values, changedField: parameters.changedField ?? null,
    });
    return type === OBJECT_TYPE ? { ...form, errors: form.errors ?? [] } : form;
  }
};

export const actionOwnerRead: PanelFixtureRead = async ({ type, name, parameters }, owner) => {
  if (type !== ACTION) return;
  if (name === "list") return ownerData(await owner.post("/action/queryList", { purpose: "manage" }));
  if (name === "executionDefinitions") {
    const descriptions = parameters.actions as { primaryKey: string; object?: { primaryKey: string } }[];
    return Promise.all(descriptions.map(async description => {
      try {
        const action = ownerData(await owner.post("/action/queryById", { id: description.primaryKey, purpose: "execute" })) as {
          target?: { keyParameter: string } | null;
        };
        const key = action.target?.keyParameter;
        ownerData(await owner.post("/action/form", {
          id: description.primaryKey, parameters: key && description.object ? { [key]: description.object.primaryKey } : {},
          readOnlyParameters: key && description.object ? [key] : [],
        }));
        return { status: "ready", payload: action };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        const http = error as { status?: number; code?: string; message: string };
        return http.status === 403
          ? { status: "forbidden", code: http.code, error: http.message }
          : { status: "error", code: http.code, error: http.message };
      }
    }));
  }
};

export const metricOwnerRead: PanelFixtureRead = async ({ type, name, parameters }, owner) => {
  if (type !== METRIC_VIEW || name !== "result") return;
  const description = await owner.post("/ontology/query/metrics/describe", { id: parameters.primaryKey });
  return owner.post("/ontology/query/metrics/execute", {
    id: parameters.primaryKey, revision: description.revision, parameters: parameters.parameters,
  });
};

type CustomerFixtureAttribute = {
  name: string; showName: string; type: string; enable: boolean; businessKey: boolean; primaryKey: boolean;
};

function customerFixtureRecord(className: string, attributes: CustomerFixtureAttribute[], row: Record<string, unknown>) {
  const fields = Object.fromEntries(Object.entries(row).map(([name, value]) =>
    [name, value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value)]));
  const primaryKey = fields[attributes.find(attribute => attribute.primaryKey)!.name];
  const parts = attributes.filter(attribute => attribute.enable && attribute.businessKey).map(attribute => fields[attribute.name] ?? "");
  return {
    className, primaryKey, label: parts.some(Boolean) ? parts.join(" / ") : primaryKey, fields,
    fieldLabels: Object.fromEntries(Object.keys(fields).map(name =>
      [name, attributes.find(attribute => attribute.name === name)?.showName ?? name])),
  };
}

export const customerOwnerRead: PanelFixtureRead = async ({ type, name, parameters }, owner) => {
  if (type === OBJECT_TYPE && name === "instanceNeighbors")
    return owner.post("/data/instance-graph/neighborhood", parameters);
  if (type !== "customer:ObjectType" && (type !== OBJECT_TYPE || !["instances", "instanceRecord"].includes(name))) return;
  if (name === "query" || name === "instances") {
    const className = String(parameters.classname);
    const attributes = await owner.get("/ontology/model/attributes", { className }) as CustomerFixtureAttribute[];
    const answer = await owner.post("/data/getWholeClassDataByPage", parameters);
    if (!answer.success) throw new HttpError(422, answer.message, answer.code);
    const fieldLabels = Object.fromEntries(attributes.filter(attribute =>
      attribute.enable && answer.readable_fields.includes(attribute.name) && !["array", "string[]", "list"].includes(attribute.type.toLowerCase()))
      .map(({ name, showName }) => [name, showName]));
    const rows = (answer.data as Record<string, unknown>[]).map(row => {
      const record = customerFixtureRecord(className, attributes, row);
      return {
        ...record, fieldLabels,
        ...(name === "instances" && { outputs: {
          detailPath: panelAddress("/browser/views", { selected: { className, primaryKey: record.primaryKey } }),
        } }),
      };
    });
    return { rows, fieldLabels, total: answer.total_count };
  }
  if (name === "record" || name === "instanceRecord" || name === "form" || name === "createForm") {
    const className = String(parameters.className);
    const primaryKey = String(parameters.primaryKey);
    const attributes = await owner.get("/ontology/model/attributes", { className }) as CustomerFixtureAttribute[];
    if (name === "createForm") return { attributes };
    const answer = await owner.post("/data/queryInfoByNode", { class: className, id: `${className}:${primaryKey}` });
    if (name === "form") return { attributes, answer };
    if (!answer.success) {
      if (answer.code === "DATA_PERMISSION_DENIED") throw new HttpError(403, answer.message, "CUSTOMER_DATA_PERMISSION");
      if (answer.code === "OBJECT_NOT_FOUND") throw new HttpError(404, answer.message, "OBJECT_NOT_FOUND");
      throw new HttpError(502, answer.message, "CUSTOMER_OBJECT_READ_FAILED");
    }
    const record = customerFixtureRecord(className, attributes, {
      ...answer.data.data, [attributes.find(attribute => attribute.primaryKey)!.name]: primaryKey,
    });
    if (name === "record") return record;
    const type = await owner.get("/ontology/model/object-type", { className });
    return { ...record, outputs: {
      detailPath: panelAddress("/browser/views", { selected: { className, primaryKey } }),
      typeLabel: type.showName || className,
    } };
  }
};

export const catalogueOwnerRead: PanelFixtureRead = async ({ type, name, parameters }, owner, viewer) => {
  if (type === USER && name === "principalDirectory") return owner.post("/platform/identity/principals", parameters);
  if ((type === PRODUCT_PANEL || type === PRODUCT_PROJECTION) && name === "grants")
    return owner.post("/authorization/objects/product-access", parameters);
  if (type === PRODUCT_PANEL && (name === "usedByRows" || name === "referenceGraph"))
    return ownerData(await owner.get("/platform/applications/panel-uses/by-panel", { domainId: viewer.domainId, panelId: String(parameters.primaryKey) }));
  if (type !== APPLICATION) return;
  if (name === "query") return ownerData(await owner.get("/platform/applications/catalogue",
    Object.fromEntries(Object.entries(parameters).map(([key, value]) => [key, String(value)]))));
  if (name === "record" || name === "entries") {
    const record = ownerData(await owner.get(`/platform/applications/catalogue/${String(parameters.primaryKey)}`)) as Record<string, unknown>;
    if (name === "record") return record;
    const { id, entry, panelUses, groups } = record;
    return { applicationId: id, entry, panelUses, groups };
  }
  if (name === "form" || name === "createForm") {
    const { target, values, changedField, section, entryId, mergeCurrentValues } = parameters;
    return ownerData(await owner.post("/platform/applications/catalogue/form", {
      target, values, changedField, section, entryId, mergeCurrentValues,
    }));
  }
};
