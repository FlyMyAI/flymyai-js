import fs from "node:fs";
import path from "node:path";

const SPEC_PATH = path.resolve(import.meta.dirname, "../openapi/agents-openapi.json");
export const OPENAPI = JSON.parse(fs.readFileSync(SPEC_PATH, "utf8"));
const SCHEMAS = OPENAPI.components?.schemas ?? {};

function compilePathMatchers(pathsObj) {
  return Object.keys(pathsObj).map((template) => {
    const regexStr =
      "^" +
      template
        .replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === "{" || ch === "}" ? ch : `\\${ch}`))
        .replace(/\{[^/}]+\}/g, "[^/]+") +
      "$";
    return { template, regex: new RegExp(regexStr), spec: pathsObj[template] };
  });
}

const MATCHERS = compilePathMatchers(OPENAPI.paths);

export function validateRequestAgainstOpenAPI({ method, url, headers, body }) {
  const parsedUrl = new URL(url);
  const pathname = parsedUrl.pathname;
  const lowerMethod = method.toLowerCase();

  const exact = MATCHERS.find((m) => m.template === pathname);
  const matched = exact ?? MATCHERS.find((m) => m.regex.test(pathname));
  if (!matched) {
    throw new Error(`OpenAPI contract violation: path '${pathname}' not found in live schema`);
  }

  const operation = matched.spec[lowerMethod];
  if (!operation) {
    throw new Error(
      `OpenAPI contract violation: method ${method.toUpperCase()} not allowed on '${matched.template}' (allowed: ${Object.keys(matched.spec).join(", ")})`,
    );
  }

  const hdrs = new Headers(headers);
  const params = operation.parameters ?? [];
  for (const param of params) {
    if (param.in === "header" && param.required) {
      const val = hdrs.get(param.name);
      if (!val || val.trim().length === 0) {
        throw new Error(
          `OpenAPI contract violation: missing required header '${param.name}' on ${method} ${matched.template}`,
        );
      }
    }
  }

  const jsonSchemaRef = operation.requestBody?.content?.["application/json"]?.schema;
  if (jsonSchemaRef && body !== undefined && !(body instanceof FormData)) {
    const parsedBody = typeof body === "string" ? JSON.parse(body) : body;
    const schemaName = jsonSchemaRef.$ref?.split("/").pop();
    const schema = schemaName ? SCHEMAS[schemaName] : jsonSchemaRef;
    if (schema && schema.properties) {
      const readOnlyProps = new Set(
        Object.entries(schema.properties)
          .filter(([, def]) => def && def.readOnly === true)
          .map(([k]) => k),
      );
      for (const reqField of schema.required ?? []) {
        if (!readOnlyProps.has(reqField) && !(reqField in parsedBody)) {
          throw new Error(
            `OpenAPI contract violation: missing required body field '${reqField}' for ${schemaName} on ${method} ${matched.template}`,
          );
        }
      }
      for (const sentKey of Object.keys(parsedBody)) {
        if (!(sentKey in schema.properties)) {
          throw new Error(
            `OpenAPI contract violation: unknown body field '${sentKey}' for ${schemaName} on ${method} ${matched.template}`,
          );
        }
      }
    }
  }

  return matched.template;
}
