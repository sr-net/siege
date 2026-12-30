import { describe, it, type TestContext } from "node:test"

import { buildSchema, GraphQLError, NoSchemaIntrospectionCustomRule } from "graphql"
import { H3, type H3Event } from "h3"

import { graphqlServer, type GraphQLServerOptions } from "#/graphql/server.ts"

const schema = buildSchema(`
  type Query { echo(value: String!): String!, requestId: String, broken: String }
  type Mutation { save(value: String!): String! }
  type Subscription { updates: String }
`)
const query = "query Echo($value: String!) { echo(value: $value) }"
const mutation = "mutation Save($value: String!) { save(value: $value) }"
const variables = { value: "hello + world" }
const json = "application/json"
const graphql = "application/graphql-response+json"

const createApp = (options: Partial<GraphQLServerOptions> = {}) =>
  new H3().all(
    "/graphql",
    graphqlServer({
      schema,
      rootResolver: () => ({
        echo: ({ value }: typeof variables) => value,
        save: ({ value }: typeof variables) => value,
        requestId: (_args: unknown, event: H3Event) => event.req.headers.get("x-request-id"),
        broken: () => {
          throw new GraphQLError("Unavailable", { extensions: { code: "UNAVAILABLE" } })
        },
      }),
      ...options,
    }),
  )

const app = createApp()
const post = (body: string, type = json, accept = json) => ({
  method: "POST",
  headers: { "content-type": type, accept },
  body,
})

describe("GraphQL over H3", () => {
  it("selects a named query on GET and refuses to execute a mutation", async (t: TestContext) => {
    const search = new URLSearchParams({
      query: `${query} ${mutation}`,
      operationName: "Echo",
      variables: JSON.stringify(variables),
    })
    const response = await app.request(`/graphql?${search.toString()}`)
    t.assert.strictEqual(response.status, 200)
    t.assert.strictEqual(response.headers.get("content-type"), `${graphql}; charset=utf-8`)
    t.assert.deepStrictEqual(await response.json(), { data: { echo: variables.value } })

    search.set("operationName", "Save")
    const rejected = await app.request(`/graphql?${search.toString()}`)
    t.assert.strictEqual(rejected.status, 405)
    t.assert.strictEqual(rejected.headers.get("allow"), "POST")
  })

  it("accepts JSON mutations and returns GraphQL response JSON when requested", async (t: TestContext) => {
    const response = await app.request(
      "/graphql",
      post(JSON.stringify({ query: mutation, variables }), `${json}; charset=UTF-8`, graphql),
    )
    t.assert.strictEqual(response.status, 200)
    t.assert.strictEqual(response.headers.get("content-type"), `${graphql}; charset=utf-8`)
    t.assert.deepStrictEqual(await response.json(), { data: { save: variables.value } })

    const wildcard = await app.request(
      "/graphql",
      post(JSON.stringify({ query, variables }), json, "*/*"),
    )
    t.assert.strictEqual(wildcard.headers.get("content-type"), `${graphql}; charset=utf-8`)

    const plain = await app.request(
      "/graphql",
      post(JSON.stringify({ query, variables }), json, json),
    )
    t.assert.strictEqual(plain.headers.get("content-type"), `${json}; charset=utf-8`)
  })

  it("passes the H3 event by default and preserves partial results and error metadata", async (t: TestContext) => {
    const params = new URLSearchParams({ query: "query Partial { requestId broken }" })
    const response = await app.request(`/graphql?${params.toString()}`, {
      headers: { "x-request-id": "abc" },
    })
    t.assert.strictEqual(response.status, 200)
    t.assert.deepStrictEqual(await response.json(), {
      data: { requestId: "abc", broken: null },
      errors: [
        {
          message: "Unavailable",
          path: ["broken"],
          locations: [{ line: 1, column: 27 }],
          extensions: { code: "UNAVAILABLE" },
        },
      ],
    })
  })

  it("supports async context and root factories, extensions and pretty output", async (t: TestContext) => {
    const custom = createApp({
      context: async (_event, params) => params.extensions,
      rootResolver: async (event) => ({
        requestId: (_args: unknown, ctx: { id: string }) => `${event.req.method}:${ctx.id}`,
      }),
      pretty: true,
    })
    const response = await custom.request(
      "/graphql",
      post(JSON.stringify({ query: "query Id { requestId }", extensions: { id: "abc" } })),
    )
    t.assert.strictEqual(
      await response.text(),
      JSON.stringify({ data: { requestId: "POST:abc" } }, null, 2),
    )
  })

  it("rejects malformed, ambiguous and invalid requests with GraphQL errors", async (t: TestContext) => {
    const cases = [
      [post("{"), 400],
      [post("[]"), 400],
      [post("{}"), 400],
      [post(JSON.stringify({ query: 42 })), 400],
      [post(JSON.stringify({ query, variables: "{" })), 400],
      [post(JSON.stringify({ query, variables: [] })), 400],
      [post(JSON.stringify({ query, extensions: true })), 400],
      [post(JSON.stringify({ query, operationName: 1 })), 400],
      [post(JSON.stringify({ query: "query Bad {" }), json, graphql), 400],
      [post(JSON.stringify({ query: "query Unknown { missing }" }), json, graphql), 422],
      [post(JSON.stringify({ query: `${query} ${mutation}`, variables })), 400],
      [post(JSON.stringify({ query, operationName: "Missing", variables })), 400],
      [post(JSON.stringify({ query, variables: {} }), json, graphql), 422],
      [post(JSON.stringify({ query: "subscription Watch { updates }" })), 400],
      [post(query, "text/plain"), 415],
      [post(query, "application/graphql"), 415],
      [post("{}", graphql), 415],
      [post("query=test", "application/x-www-form-urlencoded"), 415],
      [post("{}", `${json};charset=utf-16`), 415],
      [post("{}", json, "text/plain"), 406],
      [post("{}", json, "application/*"), 406],
      [post("{}", json, `${graphql}, ${json}`), 406],
      [post("{}", `${json}; charset=utf-8, ${json}`), 415],
    ] as const
    await Promise.all(
      cases.map(async ([request, status]) => {
        const response = await app.request("/graphql", request)
        t.assert.strictEqual(response.status, status, request.body)
        t.assert.match(await response.text(), /"errors":\[\{"message":/)
      }),
    )
    const unsupported = await app.request("/graphql", { method: "DELETE" })
    t.assert.strictEqual(unsupported.status, 405)
    t.assert.strictEqual(unsupported.headers.get("allow"), "GET, POST")
  })

  it("applies additional validation rules and document and body limits", async (t: TestContext) => {
    const introspect = post(
      JSON.stringify({ query: "query Schema { __schema { queryType { name } } }" }),
    )
    const restricted = createApp({ validationRules: [NoSchemaIntrospectionCustomRule] })
    t.assert.strictEqual((await app.request("/graphql", introspect)).status, 200)
    t.assert.strictEqual((await restricted.request("/graphql", introspect)).status, 400)
    t.assert.strictEqual(
      (await createApp({ maxTokens: 3 }).request("/graphql", introspect)).status,
      400,
    )
    t.assert.strictEqual(
      (await createApp({ maxBodySize: 8 }).request("/graphql", introspect)).status,
      413,
    )
  })
})
