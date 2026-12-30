import { MIMEType } from "node:util"

import {
  assertValidSchema,
  execute,
  getOperationAST,
  GraphQLError,
  type GraphQLFormattedError,
  type GraphQLSchema,
  parse,
  specifiedRules,
  validate,
  type ValidationRule,
} from "graphql"
import { assertBodySize, defineHandler, type H3Event, HTTPError } from "h3"

const jsonType = "application/json"
const graphqlType = "application/graphql-response+json"

const mediaType = (header: string) => {
  if (header.includes(",")) return null
  try {
    const { essence, params } = new MIMEType(header)
    const charset = params.get("charset")?.toLowerCase()
    if (charset && charset !== "utf-8" && charset !== "utf8") return null
    return essence
  } catch {
    return null
  }
}

export type GraphQLParams = {
  query: string
  operationName: string | null
  variables: Record<string, unknown> | null
  extensions: Record<string, unknown> | null
}

export type GraphQLServerOptions = {
  schema: GraphQLSchema
  context?: (event: H3Event, params: GraphQLParams) => unknown
  rootResolver?: (event: H3Event, params: GraphQLParams) => unknown
  validationRules?: readonly ValidationRule[]
  formatError?: (error: GraphQLError, event: H3Event) => GraphQLFormattedError
  pretty?: boolean
  maxBodySize?: number
  maxTokens?: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value != null && !Array.isArray(value)

const readMap = (name: string, value: unknown) => {
  if (value === "") return null
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      throw new HTTPError(`${name} is invalid JSON.`, { status: 400 })
    }
  }
  if (value == null) return null
  if (!isRecord(value)) throw new HTTPError(`${name} must be an object.`, { status: 422 })
  return value
}

const readPostBody = async (event: H3Event, maxBodySize: number) => {
  if (mediaType(event.req.headers.get("content-type") ?? "") !== jsonType) {
    throw new HTTPError("Expected application/json with UTF-8 encoding.", { status: 415 })
  }
  assertBodySize(event, maxBodySize)
  const body: unknown = await event.req.json()
  if (!isRecord(body)) throw new HTTPError("Expected a JSON object.", { status: 422 })
  return body
}

export const getGraphQLParams = async (
  event: H3Event,
  maxBodySize = 1024 * 1024,
): Promise<GraphQLParams> => {
  const { query, operationName, variables, extensions } =
    event.req.method === "POST"
      ? await readPostBody(event, maxBodySize)
      : Object.fromEntries(event.url.searchParams)
  if (typeof query !== "string" || !query.trim()) {
    throw new HTTPError("Must provide query string.", { status: 422 })
  }
  if (operationName != null && typeof operationName !== "string") {
    throw new HTTPError("operationName must be a string.", { status: 422 })
  }
  return {
    query,
    operationName: operationName || null,
    variables: readMap("variables", variables),
    extensions: readMap("extensions", extensions),
  }
}

export const graphqlServer = (options: GraphQLServerOptions) => {
  const { schema, validationRules = [], maxTokens = 10_000 } = options
  assertValidSchema(schema)
  const rules = [...specifiedRules, ...validationRules]

  return defineHandler(async (event) => {
    const { req, res } = event
    const accept = req.headers.get("accept")
    const type = !accept || accept === "*/*" ? graphqlType : mediaType(accept)
    res.headers.append("Vary", "Accept")
    res.headers.set("Cache-Control", "no-store")

    const fail = (status: number, message: string) => {
      res.status = status
      return { errors: [{ message }] }
    }
    if (req.method !== "GET" && req.method !== "POST") {
      res.headers.set("Allow", "GET, POST")
      return fail(405, "GraphQL only supports GET and POST requests.")
    }
    if (type !== jsonType && type !== graphqlType) {
      return fail(406, "Expected application/json or application/graphql-response+json.")
    }
    res.headers.set("Content-Type", `${type}; charset=utf-8`)
    const invalidStatus = type === graphqlType ? 422 : 400

    let params: GraphQLParams
    let document
    try {
      params = await getGraphQLParams(event, options.maxBodySize)
      document = parse(params.query, { maxTokens })
    } catch (error) {
      if (HTTPError.isError(error))
        return fail(error.status === 422 ? invalidStatus : error.status, error.message)
      if (error instanceof SyntaxError) return fail(400, "Invalid JSON body.")
      if (error instanceof RangeError) return fail(400, "GraphQL document is too deeply nested.")
      if (error instanceof GraphQLError) {
        res.status = 400
        return { errors: [error] }
      }
      throw error
    }

    const operation = getOperationAST(document, params.operationName)
    if (req.method === "GET" && operation && operation.operation !== "query") {
      res.headers.set("Allow", "POST")
      return fail(405, "Only queries can be performed via GET.")
    }
    if (operation?.operation === "subscription") {
      return fail(invalidStatus, "Subscriptions are not supported over this transport.")
    }
    try {
      const errors = validate(schema, document, rules)
      if (errors.length) {
        res.status = invalidStatus
        return { errors }
      }
      const result = await execute({
        schema,
        document,
        contextValue: options.context ? await options.context(event, params) : event,
        rootValue: await options.rootResolver?.(event, params),
        variableValues: params.variables,
        operationName: params.operationName,
        abortSignal: req.signal,
      })
      if (!("data" in result)) res.status = invalidStatus
      const { formatError } = options
      const payload =
        formatError && result.errors
          ? { ...result, errors: result.errors.map((error) => formatError(error, event)) }
          : result
      return options.pretty ? JSON.stringify(payload, null, 2) : payload
    } catch (error) {
      console.error(error)
      return fail(500, "Internal server error.")
    }
  })
}
