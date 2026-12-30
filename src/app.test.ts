import { randomUUID } from "node:crypto"
import { it, type TestContext } from "node:test"

import { buildApp } from "#/app.ts"
import { config } from "#/config.ts"
import { dbClient } from "#/db.ts"
import { createSchema } from "#/graphql/schema.ts"
import { logger } from "#/logger.ts"

const createApp = async (t: TestContext, env: typeof config.env = "test") => {
  t.mock.property(config, "env", env)
  t.mock.method(logger, "child", () => logger)
  t.mock.method(logger, "info", () => {})
  t.mock.method(logger, "debug", () => {})
  return buildApp(await createSchema())
}

it("handles credentialed preflight and keeps security headers on errors", async (t: TestContext) => {
  const app = await createApp(t)
  const origin = "https://example.com"
  const preflight = await app.request("/graphql", {
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  })
  t.assert.strictEqual(preflight.status, 204)
  t.assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /POST/)
  t.assert.strictEqual(preflight.headers.get("access-control-allow-headers"), "content-type")

  const invalid = await app.request("/graphql", { headers: { origin } })
  t.assert.strictEqual(invalid.status, 422)
  t.assert.strictEqual(
    invalid.headers.get("content-type"),
    "application/graphql-response+json; charset=utf-8",
  )
  for (const response of [preflight, invalid]) {
    t.assert.strictEqual(response.headers.get("access-control-allow-origin"), origin)
    t.assert.strictEqual(response.headers.get("access-control-allow-credentials"), "true")
    t.assert.strictEqual(response.headers.get("x-content-type-options"), "nosniff")
    t.assert.strictEqual(response.headers.get("x-frame-options"), "SAMEORIGIN")
    t.assert.strictEqual(response.headers.get("set-cookie"), null)
  }
  t.assert.strictEqual((await app.request("/missing")).status, 404)
})

it("shares a new session across GQLoom resolvers and reuses it on later requests", async (t: TestContext) => {
  const app = await createApp(t)
  const uuid = randomUUID()
  const db = t.mock.method(dbClient, "queryRequiredSingle", async () => ({ strat: { uuid } }))
  const mutate = (cookie = "") =>
    app.request("/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        query:
          "mutation Toggle($uuid: ID!) { likeStrat(uuid: $uuid) { uuid } unlikeStrat(uuid: $uuid) { uuid } }",
        variables: { uuid },
      }),
    })
  const response = await mutate()
  t.assert.deepStrictEqual(await response.json(), {
    data: { likeStrat: { uuid }, unlikeStrat: { uuid } },
  })
  const cookie = response.headers.get("set-cookie") ?? ""
  t.assert.match(cookie, /^sessionUuid=[\da-f-]{36};/)
  t.assert.match(cookie, /HttpOnly/)
  t.assert.match(cookie, /SameSite=Lax/)
  const sessionId = cookie.slice("sessionUuid=".length, cookie.indexOf(";"))
  const next = await mutate(`sessionUuid=${sessionId}`)
  t.assert.strictEqual(next.headers.get("set-cookie"), null)
  t.assert.strictEqual(db.mock.callCount(), 4)
  for (const call of db.mock.calls) {
    t.assert.deepStrictEqual(call.arguments[1], { stratId: uuid, sessionId })
  }
  const another = await mutate()
  t.assert.notStrictEqual(another.headers.get("set-cookie"), cookie)
})

it("keeps database errors private in production", async (t: TestContext) => {
  const app = await createApp(t, "production")
  t.mock.method(logger, "error", () => {})
  t.mock.method(dbClient, "querySingle", async () => {
    throw new Error("private database details")
  })
  const query = "query Strat { strat { uuid } }"
  const response = await app.request(`/graphql?${new URLSearchParams({ query }).toString()}`)
  const body = await response.text()
  t.assert.strictEqual(response.status, 200)
  t.assert.match(body, /Internal server error/)
  t.assert.doesNotMatch(body, /private database details/)
})
