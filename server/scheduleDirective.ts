// sched-intent: the system prompt states what the assistant can do about recurring tasks, on the turns that ask for one. Without it a model (seen live with GPT-6.1 Sol) answers
// "I cannot schedule anything" about a capability the app has. Nothing is added to a turn that did not ask for a schedule, so a trivial chat prompt does not grow.
import { SCHEDULE_TOOL_NAME } from './scheduleToolName.ts'

export type ScheduleCapabilityState = 'on' | 'admin_off' | 'unavailable'
type Lang = 'pt' | 'en' | 'es' | string

/**
 * on: the integration flag, the org's tool policy and the admin's envelope are all on. admin_off: the integration exists but the org policy or the envelope switch is off (an admin can
 * turn it on). unavailable: no scheduling integration in this deployment (SCHEDULES_ENABLED off): also an administrator's call, so the same answer.
 */
export function scheduleCapabilityState({ flag, policyAllowed, envelope }: { flag: string | undefined; policyAllowed: boolean; envelope: boolean }): ScheduleCapabilityState {
  if (flag !== '1') return 'unavailable'
  return policyAllowed && envelope ? 'on' : 'admin_off'
}

const ON: Record<string, string> = {
  pt: `Agendamento: você PODE criar tarefas recorrentes. Quando o usuário pedir algo recorrente ("a cada hora", "todo dia às 9h", "me avise quando…", "monitore…"), chame ${SCHEDULE_TOOL_NAME} com um prompt autossuficiente; ele mostra um cartão e nada é agendado até o usuário confirmar. Se ele pedir dados atuais, faça a consulta agora (web_search, se disponível) e proponha o agendamento em seguida. NUNCA diga que não consegue agendar nem peça outra ferramenta.`,
  en: `Scheduling: you CAN create recurring tasks. When the user asks for something recurring ("every hour", "every day at 9", "let me know when…", "monitor…"), call ${SCHEDULE_TOOL_NAME} with a self-contained prompt; it shows a card and nothing is scheduled until the user confirms. If they also want current data, run the lookup now (web_search, if available) and then propose the schedule. NEVER say you cannot schedule or ask for another tool.`,
  es: `Programación: PUEDES crear tareas recurrentes. Cuando el usuario pida algo recurrente ("cada hora", "todos los días a las 9", "avísame cuando…", "monitorea…"), llama a ${SCHEDULE_TOOL_NAME} con un prompt autosuficiente; muestra una tarjeta y nada se programa hasta que el usuario confirme. Si además pide datos actuales, haz la consulta ahora (web_search, si está disponible) y luego propón la programación. NUNCA digas que no puedes programar ni pidas otra herramienta.`,
}
const OFF: Record<string, string> = {
  pt: 'Agendamento: tarefas recorrentes estão desativadas neste workspace no momento. Se o usuário pedir uma, responda a parte atual do pedido normalmente e diga que um administrador precisa habilitar os agendamentos nas configurações de administração; não afirme que o aplicativo não tem esse recurso.',
  en: 'Scheduling: recurring tasks are currently switched off in this workspace. If the user asks for one, answer the immediate part of the request normally and say that an administrator must enable schedules in the admin settings; do not claim the app lacks the feature.',
  es: 'Programación: las tareas recurrentes están desactivadas en este workspace por ahora. Si el usuario pide una, responde la parte inmediata de la solicitud con normalidad y di que un administrador debe habilitar las programaciones en la configuración de administración; no afirmes que la aplicación no tiene esa función.',
}

/** The directive for a turn, or null when the turn did not ask for a schedule (`wanted: false`). */
export function scheduleDirective(state: ScheduleCapabilityState, lang: Lang, { wanted = true }: { wanted?: boolean } = {}): string | null {
  if (!wanted) return null
  const table = state === 'on' ? ON : OFF
  return table[lang] ?? table.pt!
}
