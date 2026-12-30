import { randomUUID } from "node:crypto"

import { GraphQLError, type GraphQLSchema } from "graphql"
import { getCookie, H3, type H3Event, handleCors, setCookie } from "h3"
import type { Logger } from "pino"
import { is } from "valibot"

import { config } from "#/config.ts"
import { Uuid } from "#/graphql/scalars.ts"
import { graphqlServer } from "#/graphql/server.ts"
import { logger } from "#/logger.ts"

export type GraphQLContext = {
  logger: Logger<string>
  sessionUuid: string | null
  getOrCreateSessionUuid: () => string
}

declare module "h3" {
  interface H3EventContext extends GraphQLContext {
    startedAt?: number
  }
}

const securityHeaders = {
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Origin-Agent-Cluster": "?1",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=15552000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-DNS-Prefetch-Control": "off",
  "X-Download-Options": "noopen",
  "X-Frame-Options": "SAMEORIGIN",
  "X-Permitted-Cross-Domain-Policies": "none",
  "X-XSS-Protection": "0",
}

const onRequest = (event: H3Event) => {
  const { context, req, url } = event
  context.startedAt = Date.now()
  const sessionUuid = getCookie(event, "sessionUuid")
  context.sessionUuid = is(Uuid, sessionUuid) ? sessionUuid : null
  context.logger = logger.child({ requestId: randomUUID() })
  context.getOrCreateSessionUuid = () => {
    if (context.sessionUuid != null) return context.sessionUuid

    context.sessionUuid = randomUUID()
    setCookie(event, "sessionUuid", context.sessionUuid, {
      maxAge: 60 * 60 * 24 * 400,
      httpOnly: true,
      secure: config.env === "production",
      sameSite: "lax",
    })
    return context.sessionUuid
  }

  context.logger.info({ method: req.method, path: url.pathname }, "req")
}

export const buildApp = (schema: GraphQLSchema) => {
  return new H3({
    onRequest,
    onResponse(response, { context }) {
      for (const [name, value] of Object.entries(securityHeaders)) {
        response.headers.set(name, value)
      }
      if (context.startedAt != null) {
        context.logger.info({ status: response.status, ms: Date.now() - context.startedAt }, "res")
      }
    },
  })
    .use((event) => {
      const preflight = handleCors(event, {
        credentials: true,
        origin: (origin) => origin !== "null",
        methods: ["GET", "POST"],
        exposeHeaders: ["Allow"],
      })
      if (preflight) return preflight
    })
    .all(
      "/graphql",
      graphqlServer({
        schema,
        context: (event) => event.context,
        formatError(error, event) {
          if (error.path && error.originalError && !(error.originalError instanceof GraphQLError)) {
            event.context.logger.error({ err: error.originalError }, "GraphQL resolver failed")
            if (config.env === "production") {
              return {
                message: "Internal server error.",
                locations: error.locations,
                path: error.path,
              }
            }
          }
          return error.toJSON()
        },
      }),
    )
}
