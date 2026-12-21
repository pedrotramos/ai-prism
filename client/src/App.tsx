import { useAssistantName } from './lib/branding.tsx'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { toggleSpeak, stopSpeaking, getSpeakingId, speechText } from './lib/speech.ts'
import { READ_ALOUD_LANG, readVoiceRate } from './lib/voicePrefs.ts'
import { pushHash } from './lib/hashRouter.ts'
import { useT } from './lib/i18n.tsx'
import Shell from './app/Shell.tsx'
import { TourProvider } from './components/tour/TourProvider.tsx'
import type { ShellPersonal } from './app/Shell.tsx'
import { useToasts } from './app/Toasts.tsx'
import { useSettingsState } from './app/hooks/useSettingsState.ts'
import { useSessions } from './app/hooks/useSessions.ts'
import { useStudios } from './app/hooks/useStudios.ts'
import { useDeckFocus } from './app/hooks/useDeckFocus.ts'
import { notifyTurnDone, useTurnStream } from './app/hooks/useTurnStream.ts'
import { useTurnUnread } from './lib/useTurnUnread.ts'
import { withNewSession } from './app/hooks/useSessions.ts'
import { useOauthReturn } from './app/hooks/useOauthReturn.ts'

// The app's state, wired together. Each concern lives in its own hook:
//   useToasts          notifications (friendly error copy, Details)
//   useSettingsState   identity, catalog, personal preferences, Settings dialog
//   useSessions        conversation list, open conversation, navigation, per-chat settings
//   useStudios         deck / spreadsheet / document Studios
//   useDeckFocus       sidebar rail, mobile drawer, deck focus layout
//   useTurnStream      the three turn routes and the actions built on them
// Layout lives in app/Shell.tsx; error containment in app/ErrorBoundary.tsx.
interface AppProps {
  uiLang: string
  setUiLang: Dispatch<SetStateAction<string>>
}

export default function App({ uiLang, setUiLang }: AppProps) {
  const t = useT()
  const toasts = useToasts()
  const { notifyError, pushToast } = toasts
  const cfg = useSettingsState({ notifyError })
  const s = useSessions({ notifyError, onSessionModel: cfg.setModel })
  const studios = useStudios({ currentId: s.currentId, navKey: s.navKey })
  const layout = useDeckFocus({ deckStudioId: studios.deckStudioId, navKey: s.navKey })
  const assistantName = useAssistantName()
  // the chats whose turn the user left (it ends in the background): a dot on their row while unseen, cleared when the chat is opened
  // its end is reported once, however this tab learns it; the opt-in desktop alert follows (only with the tab hidden, as for a turn on screen)
  const knownSessionIds = useMemo(() => new Set(s.sessions.map((x) => String(x.id))), [s.sessions])
  const turnUnread = useTurnUnread(s.view === 'chat' ? s.currentId : null, s.view, {
    onEnded: () => notifyTurnDone(cfg.notify, t, assistantName),
    // a new chat left before the server announced it: the unread list reports it, and its row (the one the first message gave it) joins the sidebar
    knownIds: knownSessionIds,
    onAdopt: (id, row) => s.setSessions((prev) => withNewSession(prev, { id, ...row })),
  })
  const turn = useTurnStream({ s, cfg, studios, notifyError, pushToast, t, uiLang, assistantName, onBackground: (id, newChat) => (id != null ? turnUnread.leftChat(id) : turnUnread.leftNewChat(newChat ?? null)), onBackgroundEnd: turnUnread.endedChat })
  const [voiceOpen, setVoiceOpen] = useState(false)
  useOauthReturn(pushToast, t) // the provider's return of an A2A agent's authorization (agents-t11)

  // Smart routing (D10): a NEW chat starts on the default, which is Auto while the org has routing on (shared/defaultModel.ts), unless
  // the user saved a model as their preference; an explicit pick then sticks for that chat, and
  // an opened chat keeps the model it stored (useSessions → onSessionModel).
  useEffect(() => {
    if (cfg.routing.available && s.currentId == null && !s.loadingSession && s.missingId == null) cfg.setModel(cfg.newChatModel)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg.routing.available, s.currentId, s.loadingSession])

  useEffect(() => {
    s.boot(cfg.loadCatalog)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // "Create with Claude" from the Skills settings tab: close Settings, start a
  // fresh chat and pre-fill the composer with a prompt that starts a guided
  // skill-authoring conversation.
  const startSkillCreator = () => {
    if (s.streaming) return
    cfg.closeSettings()
    void s.guardedLeave(() => {
      s.resetToNewChat()
      pushHash('#/chat')
      s.setInput(t('skillCreator.prompt'))
    })
  }

  // stable across renders so memo(Message) can skip finished bubbles
  const speakText = useCallback((text: string, id?: string) => toggleSpeak(speechText(text), { id, lang: READ_ALOUD_LANG, rate: readVoiceRate() }), [])

  // leaving the conversation ends a message read-aloud (the voice overlay's own speech has no id and is untouched)
  useEffect(() => {
    if (getSpeakingId() !== null) stopSpeaking()
  }, [s.currentId, s.view])

  const personal: ShellPersonal = {
    theme: cfg.theme,
    setTheme: cfg.setTheme,
    uiLang,
    setUiLang,
    responseLang: cfg.responseLang,
    setResponseLang: cfg.setResponseLang,
    notify: cfg.notify,
    setNotify: cfg.setNotify,
    imageModel: cfg.imageModel,
    setImageModel: cfg.setImageModel,
    imageModels: cfg.imageModels,
    imageModelDefaultId: cfg.imageModelDefaultId,
  }

  return (
    <TourProvider beforeStart={cfg.closeSettings} notifyError={(message) => pushToast({ message, tone: 'error' })}>
      <Shell
        s={s}
        cfg={cfg}
        turn={turn}
        turnUnread={turnUnread.unread}
        studios={studios}
        layout={layout}
        toasts={toasts}
        voice={{ open: voiceOpen, setOpen: setVoiceOpen }}
        personal={personal}
        onCreateSkill={startSkillCreator}
        speakText={speakText}
      />
    </TourProvider>
  )
}
