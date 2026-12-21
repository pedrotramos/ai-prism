import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import type { Row } from './_internal.ts'

// ---- per-user adopted external MCP connections --------------------------
export async function listUserMcpConnections(userEmail: Ident, userToken: Ident) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT connection_name, comment, status, last_checked_at, created_at
         FROM user_mcp_connections WHERE user_email = $1 ORDER BY created_at ASC`,
      [userEmail]
    )
    return r.rows.map((x: Row) => ({
      connectionName: x.connection_name,
      comment: x.comment || '',
      status: x.status || 'unknown',
      lastCheckedAt: x.last_checked_at,
      createdAt: x.created_at,
    }))
  })
}

export async function adoptUserMcpConnection(userEmail: Ident, userToken: Ident, connectionName: string, comment?: string | null, status?: string | null) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO user_mcp_connections (user_email, connection_name, comment, status, last_checked_at)
         VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (user_email, connection_name) DO UPDATE SET
         comment = EXCLUDED.comment,
         status = EXCLUDED.status,
         last_checked_at = NOW()`,
      [userEmail, connectionName, comment || null, status || 'unknown']
    )
  })
}

export async function setUserMcpStatus(userEmail: string, userToken: string, connectionName: string, status: string) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `UPDATE user_mcp_connections SET status = $3, last_checked_at = NOW()
         WHERE user_email = $1 AND connection_name = $2`,
      [userEmail, connectionName, status]
    )
  })
}

export async function forgetUserMcpConnection(userEmail: Ident, userToken: Ident, connectionName: string) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(`DELETE FROM user_mcp_connections WHERE user_email = $1 AND connection_name = $2`, [
      userEmail,
      connectionName,
    ])
  })
}
