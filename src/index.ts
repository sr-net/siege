import { serve } from "h3"

import { buildApp } from "#/app.ts"
import { config } from "#/config.ts"
import { dbClient } from "#/db.ts"
import { createSchema } from "#/graphql/schema.ts"

const start = async () => {
  const schema = await createSchema()
  const app = buildApp(schema)

  await dbClient.ensureConnected()

  serve(app, { port: config.port })
}

void start()
