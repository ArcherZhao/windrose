// Keep the schemas within the subset supported by strict structured outputs.
// Evidence ownership, bounded content, and conditional business rules are still
// checked against the actual task by each consumer.
const string = { type: "string" };
const integer = { type: "integer" };
const array = (items: Record<string, unknown>) => ({ type: "array", items });
const enumeration = (...values: string[]) => ({ type: "string", enum: values });
const object = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const hints = {
  paths: array(string),
  entities: array(string),
  tags: array(string),
};

export const deliverySchema = object({
  proposals: array(object({
    kind: enumeration("decision", "pitfall", "fact", "preference"),
    projectKey: string,
    title: string,
    body: string,
    evidenceRefs: array(string),
    ...hints,
  })),
});

export const reviewSchema = object({
  recommendation: enumeration("approve", "revise", "reject", "check"),
  reason: string,
  riskTier: enumeration("low", "high"),
  riskFlags: array(string),
  citations: array(object({ claim: string, evidence: integer })),
  related: array(integer),
  revision: { anyOf: [object({ title: string, body: string }), { type: "null" }] },
});

export const tasteSchema = object({
  proposals: array(object({
    title: string,
    body: string,
    direct: integer,
    quote: string,
    evidence: array(object({ n: integer, source: enumeration("instruction", "result") })),
    ...hints,
  })),
});
