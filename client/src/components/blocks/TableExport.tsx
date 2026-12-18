import { createContext, useContext, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useT, useI18n } from '../../lib/i18n.tsx'
import { buildXlsx, downloadBlob, exportFileName, toCsv, XLSX_MIME } from '../../lib/tableExport.ts'
import type { TableData } from '../../lib/tableExport.ts'

// The chat title, the file-name fallback for a table that has no caption of its
// own (a markdown table). ChatView provides it.
export const TableExportTitleContext = createContext<string>('')

// "CSV" and "Excel (.xlsx)" under a rendered table. `read` is called at click
// time, so a markdown table reads what it shows now (even if it was streaming).
// exceljs is imported on demand by buildXlsx: it is not in the main bundle.
export default function TableExport({ read, caption }: { read: () => TableData | null; caption?: string }) {
  const t = useT()
  const { locale } = useI18n()
  const chatTitle = useContext(TableExportTitleContext)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const run = async (kind: 'csv' | 'xlsx') => {
    const data = read()
    if (!data || busy) return
    setBusy(true)
    setFailed(false)
    try {
      const name = exportFileName(caption || chatTitle, new Date(), kind)
      if (kind === 'csv') {
        downloadBlob(new Blob([toCsv(data.headers, data.rows, { locale })], { type: 'text/csv;charset=utf-8' }), name)
      } else {
        const buf = await buildXlsx(data.headers, data.rows, { locale, sheetName: caption || chatTitle })
        downloadBlob(new Blob([buf as BlobPart], { type: XLSX_MIME }), name)
      }
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  const btn =
    'tap-target inline-flex items-center gap-1.5 rounded-control px-2 text-label text-muted hover:bg-surface-3 hover:text-fg transition-colors duration-fast disabled:opacity-50'
  return (
    <div role="group" aria-label={t('table.export')} data-table-export className="flex flex-wrap items-center justify-end gap-x-1 mt-1">
      {failed && (
        <span role="alert" className="text-label text-danger mr-auto">
          {t('table.exportError')}
        </span>
      )}
      <button type="button" disabled={busy} data-export="csv" title={t('table.exportCsvTitle')} onClick={() => run('csv')} className={btn}>
        <Icon.Download size={14} />
        <span>{t('table.exportCsv')}</span>
      </button>
      <button type="button" disabled={busy} data-export="xlsx" title={t('table.exportXlsxTitle')} onClick={() => run('xlsx')} className={btn}>
        <Icon.Download size={14} />
        <span>{t('table.exportXlsx')}</span>
      </button>
    </div>
  )
}
