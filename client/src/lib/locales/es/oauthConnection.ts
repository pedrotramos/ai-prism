// Spanish (es) UI catalog — oauthConnection: the optional OAuth app connection's notices in the account menu (D60).
// Namespaces owned by this file: oauthConnection.*.
// Same keys in pt/, en/ and es/; merged by ../index.ts (see ../catalogs.test.ts).
import type en from '../en/oauthConnection.ts'

// Typed against the EN catalog: a key missing here (or not in EN) is a type error.
const catalog: Record<keyof typeof en, string> = {
  'oauthConnection.budget.unsupported': 'El consumo del presupuesto no está disponible en esta versión de AI Prism. Tus límites siguen vigentes en Unity AI Gateway.',
  'oauthConnection.budget.disabled': 'El consumo del presupuesto no está disponible: el administrador no habilitó la conexión OAuth de la app para esto. Tus límites siguen vigentes en Unity AI Gateway.',
  'oauthConnection.budget.broken': 'El consumo del presupuesto no está disponible ahora: la conexión OAuth de la app no está funcionando. El administrador ve este aviso en el panel.',
  'oauthConnection.budget.not_consented': 'Para ver cuánto de tu presupuesto ya se usó, autoriza la conexión OAuth de AI Prism.',
  'oauthConnection.budget.scope_missing': 'Para ver tu presupuesto, autoriza de nuevo: la autorización actual no incluye el presupuesto.',
  'oauthConnection.budget.refused': 'Tu autorización venció o fue revocada. Autoriza de nuevo para ver el presupuesto y ejecutar las programaciones a su hora.',
  'oauthConnection.action.authorize': 'Autorizar',
  'oauthConnection.action.reauthorize': 'Autorizar de nuevo',
  'oauthConnection.action.renew': 'Renovar',
  'oauthConnection.action.revoke': 'Revocar',
  'oauthConnection.menu.consented': 'Conexión OAuth: autorizada',
  'oauthConnection.menu.expires_soon': 'Tu autorización vence en {days} días.',
  'oauthConnection.menu.not_authorized': 'Conexión OAuth: no autorizada',
  'oauthConnection.menu.adminLine': 'La conexión OAuth está habilitada, pero no está funcionando. Los usuarios están en el modo sin conexión.',
  'oauthConnection.menu.adminLink': 'Abrir el panel de administración',
  'oauthConnection.menu.label': 'Conexión OAuth de la app',
}

export default catalog
