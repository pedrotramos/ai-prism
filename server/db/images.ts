import { insertOwnedImage } from '../ownerScopedWrites.ts'
import { artifactReadSql } from '../domains/artifacts/artifactAccess.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { readOnlyOf, liveSharedOf } from './_internal.ts'
import type { Id, Row } from './_internal.ts'

// ---- generated images (bytes on a UC Volume; row keeps the path) — the binary
// sibling of decks/spreadsheets. createImage stores the volume_path that the
// image tool just wrote (see server/imageStore.js); getImage returns the row
// (incl. volume_path) so GET /api/images/:id can stream the bytes back, scoped
// by user_email like every other artifact read.
export async function createImage(userEmail: Ident, userToken: Ident, sessionId: Id, image: Parameters<typeof insertOwnedImage>[3]) {
  return withTx(userEmail, userToken, (c: DbClient) => insertOwnedImage(c, userEmail, sessionId, image))
}

export async function getImage(userEmail: Ident, userToken: Ident, imageId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT d.id, d.prompt, d.model, d.volume_path, d.content_type, ${readOnlyOf('d', 'image')} AS read_only,
              (EXISTS (SELECT 1 FROM chat_sessions ps WHERE ps.id = d.session_id AND ps.project_id IS NOT NULL) OR ${liveSharedOf('d', 'image')}) AS shared
         FROM chat_images d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', 'image')}`,
      [imageId, userEmail]
    )
    if (!r.rows.length) return null
    const x = r.rows[0]
    return {
      id: String(x.id),
      prompt: x.prompt || '',
      model: x.model || '',
      volumePath: x.volume_path,
      contentType: x.content_type || 'image/png',
      readOnly: x.read_only === true,
      shared: x.shared === true, // in a project chat: access can be revoked
    }
  })
}

// Volume paths for every image in a session — used to purge the Volume files
// before the session (and its cascading chat_images rows) is deleted.
export async function listSessionImagePaths(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT volume_path FROM chat_images WHERE session_id = $1 AND user_email = $2`,
      [sessionId, userEmail]
    )
    return r.rows.map((x: Row) => x.volume_path).filter(Boolean)
  })
}

// ---- per-user image-generation model selection (mirrors template selection) --
export async function getSelectedImageModel(userEmail: Ident, userToken: Ident) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT model_id FROM user_image_model_selection WHERE user_email = $1`, [userEmail])
    return r.rows.length ? r.rows[0].model_id : null
  })
}

export async function setSelectedImageModel(userEmail: Ident, userToken: Ident, modelId: string) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO user_image_model_selection (user_email, model_id) VALUES ($1, $2)
       ON CONFLICT (user_email) DO UPDATE SET model_id = EXCLUDED.model_id, updated_at = NOW()`,
      [userEmail, modelId]
    )
  })
}
