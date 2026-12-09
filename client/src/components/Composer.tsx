import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Dispatch, ReactNode, SetStateAction } from 'react'
import * as Icon from './Icons.tsx'
import { createRecognizer, dictationSupported } from '../lib/speech.ts'
import { useI18n } from '../lib/i18n.tsx'
import {
  availableCommandIds,
  canonicalCompactText,
  nextIndex,
  parseSkillPrefix,
  parseSlashCommand,
  prefillText,
  slashMenuItems,
  SLASH_COMMANDS,
} from '../lib/slashCommands.ts'
import SlashMenu, { SlashHelp, slashItemId } from './composer/SlashMenu.tsx'
import PlusMenu from './composer/PlusMenu.tsx'
import AttachmentChips from './composer/AttachmentChips.tsx'
import ToolChips from './composer/ToolChips.tsx'
import BundleConfirm from './composer/BundleConfirm.tsx'
import type { PendingFolder } from './composer/BundleConfirm.tsx'
import { BundleTooLargeError, bundleOriginOf, collectFromDrop, entriesFromFileList, markBundle, MAX_WALK, packFolder, prefilter, refusalText, setBundleMeta } from '../lib/folderBundle.ts'
import type { ArchiveSupport, BundleEntry } from '../lib/folderBundle.ts'
import { AgentChips, AgentMentionMenu, agentOptionId } from './composer/AgentMention.tsx'
import { applyMention, filterAgents, mentionQuery } from '../lib/agentMention.ts'
import type { CatalogAgent } from '../lib/agentCatalog.ts'

// The message composer: text box, "/" command menu, "+" menu (files, images,
// audio/video, commands), attachment and pinned-skill chips, dictation, voice
// mode and Send/Stop.
//
// Keyboard: Enter sends, Shift+Enter adds a line; with the "/" suggestions open
// the arrows move, Enter/Tab pick and Esc closes (the text stays). No confirm
// dialogs anywhere: a command runs, a message sends.
//
// Screen readers: the ARIA 1.1 combobox pattern. A wrapper with role=combobox
// (aria-haspopup=listbox, aria-expanded, aria-owns and aria-controls -> the
// listbox while open; axe requires aria-controls on an expanded combobox)
// contains the textarea, which keeps its native multiline textbox role and
// carries aria-autocomplete=list, aria-controls -> the listbox and
// aria-activedescendant -> the active option. A polite status line announces
// how many suggestions the filter left. No role on the <textarea> itself:
// HTML-ARIA allows none there (axe aria-allowed-role).
//
// Commands (lib/slashCommands.js): `onCommand(id, arg)` runs the app-side ones
// (/nova, /modelo, /historico, ...), optionally narrowed to the ids in
// `commands`; without it the menu offers only /compactar (sent as text, the app
// parses it) and /ajuda (answered here). `models` feeds the second step of
// /modelo; `skills` lets "/<skill>" pin an authored skill for the next message,
// sent as `opts.skills` (skill ids) to onSend(text, files, opts).
//
// Folders and ZIPs (B31-4): when the server publishes `archive` (GET /api/models), the "+" menu gains "Attach folder", a
// dropped folder is walked, and a .zip is accepted. A folder is prefiltered with the server's policy, one confirm line shows
// the counts, and only then is it packed into ONE .zip File (lib/folderBundle.ts); the server stays the authority.
// "@" lists the agents the caller can run (`agents`, from /api/agent-catalog) and picking one adds a chip; the chips' keys are sent as `opts.agents`
// (the turn's `mentionedAgents`). The chip is state, not text in the message.

const DICTATION_LANG: Record<string, string> = { pt: 'pt-BR', en: 'en-US', es: 'es-ES' }

// Fitts: 44 px on phones, 36 px from md up.
const ICON_BTN =
  'shrink-0 inline-flex items-center justify-center w-11 h-11 md:w-9 md:h-9 rounded-control transition-colors duration-fast'
const QUIET_BTN = `${ICON_BTN} text-muted hover:text-fg hover:bg-surface-3`

// A pinnable authored skill / a catalog model, as far as the composer reads them.
interface ComposerSkill {
  id: string | number
  name: string
  title?: string
  enabled?: boolean
}

interface ComposerModel {
  id: string
  label?: string
  provider?: string
  blurb?: string | null
}

type Translate = (key: string, vars?: Record<string, unknown>) => string

// The recognizer type exported by lib/speech.ts omits start()/stop(); this is the slice used here.
interface RecognizerControls {
  start(): void
  stop(): void
}

type MenuItems = NonNullable<ReturnType<typeof slashMenuItems<ComposerSkill, ComposerModel>>>

interface ComposerProps {
  value: string
  onChange: (value: string) => void
  onSend: (text: string, files: File[], opts?: { skills?: (string | number)[]; agents?: string[] }) => void
  onStop: () => void
  streaming: boolean
  files: File[]
  setFiles: Dispatch<SetStateAction<File[]>>
  supportedExt?: string[]
  mediaExt?: string[]
  /** ZIP / folder attachments: null or absent hides every entry point (ARCHIVE_UPLOADS=off) */
  archive?: ArchiveSupport | null
  onOpenVoice: () => void
  onCommand?: (id: string, arg: string) => void
  commands?: Iterable<string>
  models?: ComposerModel[]
  skills?: ComposerSkill[]
  /** the agents the caller can run: the `@` list; none (or absent) turns the mention off */
  agents?: CatalogAgent[]
  /** an agent to start with as a chip (the Agents tab's "Use in chat"): added once, then `onSeedAgentTaken` clears it */
  /** changes whenever the conversation on screen changes: the mentions belong to one chat and do not cross into the next */
  chatKey?: string | number
  seedAgent?: CatalogAgent | null
  onSeedAgentTaken?: () => void
  onStartTemporary?: () => void
  /** Selected sources, shown as removable chips above the message box. */
  sourceChips?: ReactNode
  /** Tools button (icon stack and count). */
  toolsButton?: ReactNode
  /** Response-style picker. */
  styleButton?: ReactNode
  /** the per-chat picker of the released Unity Catalog skills (SK2); renders nothing when none is readable */
  skillsButton?: ReactNode
  /** Model picker trigger. */
  modelButton?: ReactNode
}

export default function Composer({
  value,
  onChange,
  onSend,
  onStop,
  streaming,
  files,
  setFiles,
  supportedExt,
  mediaExt,
  archive,
  onOpenVoice,
  onCommand,
  commands,
  models,
  skills,
  agents,
  seedAgent,
  onSeedAgentTaken,
  chatKey,
  onStartTemporary,
  sourceChips,
  toolsButton,
  styleButton,
  skillsButton,
  modelButton,
}: ComposerProps) {
  // useI18n() comes from i18n.jsx (untyped JS), which infers a one-argument `t`
  const { t, locale } = useI18n() as { t: Translate; locale: string }
  const fileInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const recRef = useRef<RecognizerControls | null>(null)
  const baseRef = useRef('')
  const dragDepth = useRef(0)
  const listId = useId().replace(/:/g, '') // usable as a CSS id selector
  const [listening, setListening] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [menuIndex, setMenuIndex] = useState(0)
  // Esc hides the menu for the current text; any edit brings it back
  const [dismissedFor, setDismissedFor] = useState<string | null>(null)
  const [helpOpen, setHelpOpen] = useState(false)
  const [pinned, setPinned] = useState<ComposerSkill[]>([])
  // folders waiting for their confirm line (a drop can bring several), and why one was refused outright
  const [pendingFolders, setPendingFolders] = useState<PendingFolder[]>([])
  const [packing, setPacking] = useState(false)
  const [folderNotice, setFolderNotice] = useState('')
  // agents mentioned with `@` for the next message, and the "@" menu state
  const [mentioned, setMentioned] = useState<CatalogAgent[]>([])
  // mentions are per chat: a new conversation starts with none (declared before the seed so a seed for the new chat is added after the reset)
  useEffect(() => setMentioned([]), [chatKey])
  // the agent the Agents tab opened this chat with: a chip, taken once
  useEffect(() => {
    if (!seedAgent) return
    setMentioned((prev) => (prev.some((m) => m.key === seedAgent.key) ? prev : [...prev, seedAgent]))
    onSeedAgentTaken?.()
  }, [seedAgent]) // eslint-disable-line react-hooks/exhaustive-deps
  const [caret, setCaret] = useState(0)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [mentionDismissed, setMentionDismissed] = useState<string | null>(null)
  // where the caret goes once the text without the picked `@query` is rendered (set in the same commit, so fast typing cannot race it)
  const pendingCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    const ta = taRef.current
    if (pendingCaret.current === null || !ta) return
    ta.focus()
    ta.setSelectionRange(pendingCaret.current, pendingCaret.current)
    pendingCaret.current = null
  }, [value])

  const media = mediaExt || []
  const available = useMemo(() => availableCommandIds({ hasHandler: !!onCommand, commands }), [onCommand, commands])
  const allItems = useMemo(
    () => slashMenuItems(value, { t, available, skills: skills || [], models: models || [] }),
    [value, t, available, skills, models]
  )
  const items = dismissedFor === value ? null : allItems
  const menuOpen = !!items
  // the "@" suggestions: only while the "/" menu is closed and there is a mention under the caret
  const mentionAt = !menuOpen && agents?.length ? mentionQuery(value, caret) : null
  const suggestions = useMemo(
    () => (mentionAt ? filterAgents((agents || []).filter((a) => !mentioned.some((m) => m.key === a.key)), mentionAt.query) : []),
    [mentionAt?.start, mentionAt?.query, agents, mentioned] // eslint-disable-line react-hooks/exhaustive-deps
  )
  const mentionOpen = !!mentionAt && suggestions.length > 0 && mentionDismissed !== value
  const mentionActive = mentionOpen ? Math.min(mentionIndex, suggestions.length - 1) : -1
  const popupOpen = menuOpen || mentionOpen
  const activeIndex = menuOpen ? Math.min(menuIndex, items.length - 1) : -1

  // a new filter result starts at the top
  useEffect(() => setMenuIndex(0), [allItems])
  useEffect(() => setMentionIndex(0), [mentionAt?.query])

  // auto-grow the textarea with its content (up to max-h-48) — a fixed
  // one-line box feels cramped, especially in the narrow focus-mode column
  useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = Math.min(ta.scrollHeight, 192) + 'px'
  }, [value])

  const focusBox = () => requestAnimationFrame(() => taRef.current?.focus())

  const addFiles = (list: ArrayLike<File> | null | undefined) => {
    const incoming = Array.from(list || [])
    if (!incoming.length) return
    // a .zip the user picked or dropped is an archive (the folder packer marks its own)
    if (archive) for (const f of incoming) if (archive.extensions.some((x) => f.name.toLowerCase().endsWith('.' + x)) && !bundleOriginOf(f)) markBundle(f, 'zip')
    setFiles((prev) => {
      const names = new Set(prev.map((f) => f.name + f.size))
      return [...prev, ...incoming.filter((f) => !names.has(f.name + f.size))].slice(0, 10)
    })
  }

  // One hidden input serves every "+" entry; each sets its own accept list.
  // Images are always acceptable (vision input); audio/video only when the
  // workspace advertises media_extensions (transcribed server-side).
  const docAccept = [...(supportedExt || []), ...(archive?.extensions || [])].map((e) => '.' + e)
  const mediaAccept = [...media.map((e) => '.' + e), 'audio/*', 'video/*']
  const pickFiles = (accept: string[]) => {
    const input = fileInput.current
    if (!input) return
    input.accept = accept.join(',')
    input.click()
  }

  // A folder (picked or dropped) arrives as relative paths + files: decide what is sent, then ask once.
  const offerFolder = (name: string, entries: BundleEntry[], truncated = false) => {
    if (!archive) return
    setFolderNotice('')
    const result = prefilter(entries, archive.policy)
    if (truncated || result.refusal === 'too_many_entries') return setFolderNotice(t('attach.refuse.too_many_entries', { max: MAX_WALK }))
    if (result.refusal) return setFolderNotice(t(`attach.refuse.${result.refusal}`))
    setPendingFolders((prev) => [...prev, { name: name || t('attach.folder'), result }])
  }

  const confirmFolder = async () => {
    const head = pendingFolders[0]
    if (!head || packing) return
    setPacking(true)
    try {
      const zip = await packFolder(head.result.keep, head.name, archive?.policy.maxBytes)
      setBundleMeta(zip, { read: head.result.keep.length, skipped: head.result.skipped.length, skippedList: head.result.skipped })
      addFiles([zip])
    } catch (err) {
      // the packed ZIP is over the cap the server publishes: the same copy as a refused ZIP, and nothing is attached
      setFolderNotice(err instanceof BundleTooLargeError ? refusalText(t, err.code) : t('attach.packFailed'))
    } finally {
      setPacking(false)
      setPendingFolders((prev) => prev.slice(1))
      focusBox()
    }
  }

  const cancelFolder = () => {
    setPendingFolders((prev) => prev.slice(1))
    focusBox()
  }

  // Paste-to-attach: files on the clipboard (a screenshot, "copy image", a file
  // copied in the OS file manager) are attached like any other; plain text is
  // left to the textarea. A pasted image usually has a generic name
  // ("image.png") that would collide with the name+size dedup key, so each gets
  // a unique one.
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items
    if (!items) return
    const pasted: File[] = []
    for (const it of items) {
      if (it.kind !== 'file') continue
      const blob = it.getAsFile()
      if (!blob) continue
      const generic = !blob.name || /^image\.(png|jpe?g|gif|webp)$/i.test(blob.name)
      if (generic && (blob.type || '').startsWith('image/')) {
        const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg')
        pasted.push(new File([blob], `pasted-${pasted.length + 1}-${blob.size}.${ext}`, { type: blob.type }))
      } else {
        pasted.push(blob)
      }
    }
    if (pasted.length) {
      e.preventDefault() // don't also drop the binary as text into the box
      addFiles(pasted)
    }
  }

  // Drag and drop over the whole composer. A depth counter keeps the highlight
  // steady while the pointer crosses child elements.
  const hasFiles = (e: React.DragEvent<HTMLDivElement>) => Array.from(e.dataTransfer?.types || []).includes('Files')
  const dropHandlers = {
    onDragEnter: (e: React.DragEvent<HTMLDivElement>) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth.current += 1
      setDragOver(true)
    },
    onDragOver: (e: React.DragEvent<HTMLDivElement>) => {
      if (hasFiles(e)) e.preventDefault()
    },
    onDragLeave: () => {
      dragDepth.current = Math.max(0, dragDepth.current - 1)
      if (!dragDepth.current) setDragOver(false)
    },
    onDrop: (e: React.DragEvent<HTMLDivElement>) => {
      if (!e.dataTransfer?.files?.length) return
      e.preventDefault()
      dragDepth.current = 0
      setDragOver(false)
      // the entries must be read inside the event: the DataTransfer is empty afterwards
      const items = archive ? Array.from(e.dataTransfer.items || []) : []
      const entries = items.map((it) => (it.kind === 'file' ? it.webkitGetAsEntry?.() ?? null : null))
      const dirs = entries.filter((x): x is FileSystemEntry => !!x?.isDirectory)
      if (!dirs.length) return addFiles(e.dataTransfer.files)
      addFiles(items.filter((it, i) => it.kind === 'file' && !entries[i]?.isDirectory).map((it) => it.getAsFile()).filter((f): f is File => !!f))
      for (const dir of dirs) void collectFromDrop(dir as never).then((r) => offerFolder(r.folderName, r.entries, r.truncated))
    },
  }

  const pinSkill = (skill: ComposerSkill) => setPinned((prev) => (prev.some((s) => s.id === skill.id) ? prev : [...prev, skill]))

  const runCommand = (id: string, arg = '') => {
    setDismissedFor(null)
    if (id === 'compact') {
      // the app parses compaction from the text it receives (lib/compaction.js)
      onSend(arg ? `/compactar ${arg}` : '/compactar', [])
      return
    }
    if (SLASH_COMMANDS.some((c) => c.id === id && c.prefill)) {
      // an artifact shortcut: the lead-in lands in the box and the caret goes there to finish it
      onChange(prefillText(id, arg, t))
      setHelpOpen(false)
      focusBox()
      return
    }
    onChange('')
    if (id === 'help') {
      setHelpOpen(true)
      focusBox()
      return
    }
    setHelpOpen(false)
    onCommand?.(id, arg)
  }

  const pick = (item: MenuItems[number]) => {
    // `kind` says which of cmd / skill / model the menu row carries
    if (item.kind === 'skill') {
      pinSkill(item.skill!)
      onChange('')
    } else if (item.kind === 'model') {
      onChange('')
      onCommand?.('model', item.model!.id)
    } else if (item.cmd!.arg === 'model' && (models || []).length) {
      // second step: list the models to pick from
      onChange(`/${t('composer.slash.cmd.model')} `)
    } else {
      runCommand(item.cmd!.id)
    }
    focusBox()
  }

  const pickMention = (agent: CatalogAgent) => {
    if (!mentionAt) return
    const next = applyMention(value, mentionAt)
    setMentioned((prev) => (prev.some((m) => m.key === agent.key) ? prev : [...prev, agent]))
    pendingCaret.current = next.caret
    onChange(next.text)
    setCaret(next.caret)
  }

  const doSend = () => {
    if (streaming) return
    const command = parseSlashCommand(value)
    if (command && available.has(command.cmd.id)) {
      if (command.cmd.id === 'compact') return onSend(canonicalCompactText(value)!, []) // non-null: the text parsed as /compact
      return runCommand(command.cmd.id, command.arg)
    }
    let text = value
    let pins = pinned
    const prefixed = parseSkillPrefix(value, skills)
    if (prefixed) {
      pins = pins.some((s) => s.id === prefixed.skill.id) ? pins : [...pins, prefixed.skill]
      text = prefixed.rest
      if (!text.trim() && files.length === 0) {
        setPinned(pins)
        onChange('')
        return
      }
    }
    if (!text.trim() && files.length === 0) return
    const opts = { ...(pins.length ? { skills: pins.map((s) => s.id) } : {}), ...(mentioned.length ? { agents: mentioned.map((a) => a.key) } : {}) }
    onSend(text, files, Object.keys(opts).length ? opts : undefined)
    setPinned([])
    setMentioned([])
    setHelpOpen(false)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return // IME candidate selection, not a send
    if (mentionOpen) {
      if (['ArrowDown', 'ArrowUp'].includes(e.key) || (e.key === 'Home' && e.ctrlKey) || (e.key === 'End' && e.ctrlKey)) {
        e.preventDefault()
        setMentionIndex(nextIndex(mentionActive, suggestions.length, e.key))
        return
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault()
        pickMention(suggestions[mentionActive]!)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setMentionDismissed(value)
        return
      }
    }
    if (menuOpen) {
      if (['ArrowDown', 'ArrowUp'].includes(e.key) || (e.key === 'Home' && e.ctrlKey) || (e.key === 'End' && e.ctrlKey)) {
        e.preventDefault()
        setMenuIndex(nextIndex(activeIndex, items.length, e.key))
        return
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault()
        pick(items[activeIndex]!)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setDismissedFor(value)
        return
      }
    }
    if (e.key === 'Escape' && helpOpen) {
      e.preventDefault()
      setHelpOpen(false)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      doSend()
    }
  }

  const toggleDictation = () => {
    if (listening) {
      recRef.current?.stop()
      return
    }
    baseRef.current = value ? value.replace(/\s+$/, '') + ' ' : ''
    const rec = createRecognizer({
      lang: DICTATION_LANG[locale] || 'pt-BR',
      onResult: (said: string) => onChange(baseRef.current + said),
      onEnd: () => setListening(false),
      onError: () => setListening(false),
    })
    if (!rec) return
    const ctl = rec as unknown as RecognizerControls // see RecognizerControls
    recRef.current = ctl
    ctl.start()
    setListening(true)
  }

  const plusGroups = [
    {
      id: 'attach',
      label: t('composer.plus.groupAttach'),
      items: [
        {
          id: 'files',
          icon: 'Paperclip',
          label: t('composer.attach'),
          hint: t('composer.plus.filesHint'),
          onSelect: () => pickFiles([...docAccept, 'image/*', ...(media.length ? mediaAccept : [])]),
        },
        ...(archive
          ? [{ id: 'folder', icon: 'Folder', label: t('attach.folder'), hint: t('attach.folderHint'), onSelect: () => folderInput.current?.click() }]
          : []),
        { id: 'images', icon: 'Image', label: t('composer.plus.images'), hint: t('composer.plus.imagesHint'), onSelect: () => pickFiles(['image/*']) },
        ...(media.length
          ? [{ id: 'media', icon: 'Waveform', label: t('composer.plus.media'), hint: t('composer.plus.mediaHint'), onSelect: () => pickFiles(mediaAccept) }]
          : []),
      ],
    },
    {
      id: 'commands',
      label: t('composer.plus.groupCommands'),
      items: [
        // W3-6: offered while the open chat is not already a temporary one
        ...(onStartTemporary
          ? [{ id: 'temporary', icon: 'Lock', label: t('composer.plus.temporary'), hint: t('composer.plus.temporaryHint'), onSelect: onStartTemporary }]
          : []),
        {
          id: 'slash',
          icon: 'Terminal',
          label: t('composer.plus.commands'),
          hint: t('composer.plus.commandsHint'),
          onSelect: () => {
            setDismissedFor(null)
            onChange('/')
            focusBox()
          },
        },
      ],
    },
  ]

  const canSend = !!value.trim() || files.length > 0

  return (
    <div className="px-3 md:px-0" data-composer="">
      <div
        {...dropHandlers}
        data-tour="composer"
        // container-type: the picker labels collapse by the composer's own width, not the viewport's
        className={`relative [container-type:inline-size] rounded-composer border bg-raised transition-colors duration-fast shadow-raised has-[textarea:focus-visible]:outline has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-[color:var(--focus-ring)] ${
          dragOver ? 'border-accent ring-2 ring-accent-soft' : 'border-border'
        }`}
      >
        {menuOpen && <SlashMenu id={listId} items={items} activeIndex={activeIndex} onPick={pick} onHover={setMenuIndex} />}
        {mentionOpen && <AgentMentionMenu id={listId} items={suggestions} activeIndex={mentionActive} onPick={pickMention} onHover={setMentionIndex} />}
        <div role="status" aria-live="polite" className="sr-only">
          {menuOpen ? t(items.length === 1 ? 'composer.slash.countOne' : 'composer.slash.count', { n: items.length }) : mentionOpen ? t(suggestions.length === 1 ? 'composer.agents.countOne' : 'composer.agents.count', { n: suggestions.length }) : ''}
        </div>
        {!menuOpen && helpOpen && (
          <SlashHelp
            available={available}
            onClose={() => {
              setHelpOpen(false)
              focusBox()
            }}
          />
        )}
        {dragOver && (
          <div
            aria-hidden="true"
            className="absolute inset-0 z-raised flex items-center justify-center rounded-composer bg-sunk border-2 border-dashed border-accent text-body text-fg pointer-events-none"
          >
            <Icon.Upload size={18} className="mr-2 text-accent" />
            {archive ? t('attach.dropHint') : t('composer.dropHint')}
          </div>
        )}

        {sourceChips}
        <AgentChips agents={mentioned} onRemove={(key: string) => setMentioned((prev) => prev.filter((a) => a.key !== key))} />
        <ToolChips skills={pinned} onRemove={(id: string | number) => setPinned((prev) => prev.filter((s) => s.id !== id))} />
        {folderNotice && (
          <div role="alert" className="mx-3 mt-3 flex items-start gap-2 rounded-control border border-border bg-danger-soft px-3 py-2 text-label text-fg">
            <Icon.AlertTriangle size={14} className="mt-0.5 shrink-0 text-danger" aria-hidden="true" />
            <span className="flex-1">{folderNotice}</span>
            <button type="button" onClick={() => setFolderNotice('')} aria-label={t('attach.dismiss')} title={t('attach.dismiss')} className="shrink-0 inline-flex items-center justify-center w-6 h-6 rounded-control text-muted hover:text-fg">
              <Icon.Close size={12} />
            </button>
          </div>
        )}
        {pendingFolders[0] && <BundleConfirm pending={pendingFolders[0]} busy={packing} onConfirm={confirmFolder} onCancel={cancelFolder} />}
        <AttachmentChips files={files} mediaExt={media} onRemove={(i: number) => setFiles((prev) => prev.filter((_, j) => j !== i))} />

        {/* two rows (textarea on top, controls below): the placeholder never
            wraps behind the buttons, no matter how narrow the chat column
            gets (e.g. Studio focus mode) */}
        <div
          role="combobox"
          aria-label={t('composer.inputLabel')}
          aria-haspopup="listbox"
          aria-expanded={popupOpen}
          aria-owns={popupOpen ? listId : undefined}
          aria-controls={popupOpen ? listId : undefined}
          className="px-3 pt-2 pb-1"
        >
          <textarea
            ref={taRef}
            rows={1}
            aria-label={t('composer.inputLabel')}
            aria-controls={popupOpen ? listId : undefined}
            aria-activedescendant={menuOpen ? slashItemId(listId, activeIndex) : mentionOpen ? agentOptionId(listId, mentionActive) : undefined}
            aria-autocomplete="list"
            value={value}
            onChange={(e) => {
              setDismissedFor(null)
              setMentionDismissed(null)
              setCaret(e.target.selectionStart ?? e.target.value.length)
              onChange(e.target.value)
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            placeholder={listening ? t('composer.listening') : t('composer.placeholder')}
            className="w-full max-h-48 resize-none bg-transparent py-1 text-title md:text-body leading-6 md:leading-6 placeholder:text-faint"
          />
        </div>
        <div className="flex items-center gap-1 px-2 pb-2">
          <PlusMenu groups={plusGroups} buttonClassName={QUIET_BTN} />
          <input
            ref={fileInput}
            type="file"
            multiple
            tabIndex={-1}
            aria-hidden="true"
            className="hidden"
            onChange={(e) => {
              addFiles(e.target.files)
              e.target.value = ''
            }}
          />
          {archive && (
            <input
              ref={folderInput}
              type="file"
              multiple
              tabIndex={-1}
              aria-hidden="true"
              className="hidden"
              data-testid="composer-folder-input"
              {...({ webkitdirectory: '' } as object)}
              onChange={(e) => {
                const { folderName, entries } = entriesFromFileList(e.target.files || [])
                e.target.value = ''
                if (entries.length) offerFolder(folderName, entries)
              }}
            />
          )}
          {toolsButton}
          <span className="flex-1" />
          {skillsButton}
          {styleButton}
          {modelButton}
          {dictationSupported && (
            <button
              type="button"
              onClick={toggleDictation}
              aria-pressed={listening}
              aria-label={t('composer.dictate')}
              title={t('composer.dictate')}
              className={`${ICON_BTN} relative ${listening ? 'text-accent-text bg-accent-soft' : 'text-muted hover:text-fg hover:bg-surface-3'}`}
            >
              {listening && <span className="absolute inset-0 rounded-control bg-accent animate-pulse-ring" />}
              <Icon.Mic size={19} />
            </button>
          )}

          <button
            type="button"
            onClick={onOpenVoice}
            aria-label={t('composer.voiceMode')}
            title={t('composer.voiceMode')}
            className={QUIET_BTN}
          >
            <Icon.Waveform size={19} />
          </button>

          {streaming ? (
            <button
              type="button"
              onClick={onStop}
              aria-label={t('composer.stop')}
              title={t('composer.stop')}
              className={`${ICON_BTN} bg-surface-3 hover:bg-border text-fg`}
            >
              <Icon.Stop size={18} />
            </button>
          ) : (
            <button
              type="button"
              onClick={doSend}
              disabled={!canSend}
              aria-label={t('composer.send')}
              title={t('composer.send')}
              className={`${ICON_BTN} bg-action text-on-action hover:brightness-110 disabled:bg-disabled disabled:text-disabled-text disabled:cursor-not-allowed disabled:hover:brightness-100`}
            >
              <Icon.Send size={18} />
            </button>
          )}
        </div>
      </div>
      <p className="text-center text-balance text-caption text-muted mt-2 mb-1.5 px-2">{t('composer.disclaimer')}</p>
    </div>
  )
}
