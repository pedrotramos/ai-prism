// English UI catalog — oauthConnection: the optional OAuth app connection's notices in the account menu (D60).
// Namespaces owned by this file: oauthConnection.*.
// Same keys in pt/, en/ and es/; merged by ../index.ts (see ../catalogs.test.ts).
export default {
  'oauthConnection.budget.unsupported': 'Budget usage is not available in this version of AI Prism. Your limits still apply in Unity AI Gateway.',
  'oauthConnection.budget.disabled': 'Budget usage is not available: the administrator has not enabled the app\'s OAuth connection for it. Your limits still apply in Unity AI Gateway.',
  'oauthConnection.budget.broken': 'Budget usage is not available right now: the app\'s OAuth connection is not working. The administrator sees this warning in the admin panel.',
  'oauthConnection.budget.not_consented': 'To see how much of your budget has been used, authorize the AI Prism OAuth connection.',
  'oauthConnection.budget.scope_missing': 'To see your budget, authorize again: the current authorization does not include the budget.',
  'oauthConnection.budget.refused': 'Your authorization expired or was revoked. Authorize again to see your budget and run schedules on time.',
  'oauthConnection.action.authorize': 'Authorize',
  'oauthConnection.action.reauthorize': 'Authorize again',
  'oauthConnection.action.renew': 'Renew',
  'oauthConnection.action.revoke': 'Revoke',
  'oauthConnection.menu.consented': 'OAuth connection: authorized',
  'oauthConnection.menu.expires_soon': 'Your authorization expires in {days} days.',
  'oauthConnection.menu.not_authorized': 'OAuth connection: not authorized',
  'oauthConnection.menu.adminLine': 'The OAuth connection is enabled but not working. Users are in the no-connection mode.',
  'oauthConnection.menu.adminLink': 'Open the admin panel',
  'oauthConnection.menu.label': 'App OAuth connection',
}
