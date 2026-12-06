// Portuguese (pt-BR) UI catalog — oauthConnection: the optional OAuth app connection's notices in the account menu (D60).
// Namespaces owned by this file: oauthConnection.*.
// Same keys in pt/, en/ and es/; merged by ../index.ts (see ../catalogs.test.ts).
import type en from '../en/oauthConnection.ts'

// Typed against the EN catalog: a key missing here (or not in EN) is a type error.
const catalog: Record<keyof typeof en, string> = {
  'oauthConnection.budget.unsupported': 'Consumo do budget indisponível nesta versão do AI Prism. Seus limites continuam valendo no Unity AI Gateway.',
  'oauthConnection.budget.disabled': 'Consumo do budget indisponível: o administrador não habilitou a conexão OAuth do app para isso. Seus limites continuam valendo no Unity AI Gateway.',
  'oauthConnection.budget.broken': 'Consumo do budget indisponível agora: a conexão OAuth do app não está funcionando. O administrador vê esse aviso no painel.',
  'oauthConnection.budget.not_consented': 'Para ver quanto do seu budget já foi usado, autorize a conexão OAuth do AI Prism.',
  'oauthConnection.budget.scope_missing': 'Para ver o seu budget, autorize de novo: a autorização atual não inclui o budget.',
  'oauthConnection.budget.refused': 'Sua autorização expirou ou foi revogada. Autorize de novo para ver o budget e rodar agendamentos no horário.',
  'oauthConnection.action.authorize': 'Autorizar',
  'oauthConnection.action.reauthorize': 'Autorizar de novo',
  'oauthConnection.action.renew': 'Renovar',
  'oauthConnection.action.revoke': 'Revogar',
  'oauthConnection.menu.consented': 'Conexão OAuth: autorizada',
  'oauthConnection.menu.expires_soon': 'Sua autorização vence em {days} dias.',
  'oauthConnection.menu.not_authorized': 'Conexão OAuth: não autorizada',
  'oauthConnection.menu.adminLine': 'A conexão OAuth está habilitada, mas não está funcionando. Os usuários estão no modo sem conexão.',
  'oauthConnection.menu.adminLink': 'Abrir o painel de administração',
  'oauthConnection.menu.label': 'Conexão OAuth do app',
}

export default catalog
