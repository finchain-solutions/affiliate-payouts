/** RFC 4180 reader: quotes, escaped quotes, line breaks inside quotes; comma or semicolon. */
export function parseCsv(text: string): { line: number; cells: string[] }[] {
  const src = text.replace(/^\uFEFF/, '')
  const head = src.slice(0, src.search(/[\r\n]|$/))
  const sep = head.split(';').length > head.split(',').length ? ';' : ','
  const rows: { line: number; cells: string[] }[] = []
  let cells: string[] = [], cell = '', quoted = false, line = 1, start = 1
  const endRow = () => {
    cells.push(cell)
    if (cells.some(c => c.trim() !== '')) rows.push({ line: start, cells: cells.map(c => c.trim()) })
    cells = []
    cell = ''
  }
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (c === '\n') line++
    if (quoted) {
      if (c !== '"') cell += c
      else if (src[i + 1] === '"') { cell += '"'; i++ }
      else quoted = false
    } else if (c === '"' && cell.trim() === '') { cell = ''; quoted = true }
    else if (c === sep) { cells.push(cell); cell = '' }
    else if (c === '\n') { endRow(); start = line }
    else if (c !== '\r') cell += c
  }
  if (quoted) throw new Error(`A quote opened on line ${start} is never closed`)
  endRow()
  return rows
}

/** Reads named columns. `columns` maps our field to the header names we accept for it. */
export function readTable<K extends string>(text: string, columns: Record<K, string[]>, optional: NoInfer<K>[] = []): ({ line: number } & Record<K, string>)[] {
  const [head, ...rows] = parseCsv(text)
  if (!head) throw new Error('The file is empty')
  const names = head.cells.map(c => c.toLowerCase().replace(/[\s-]+/g, '_'))
  const at = {} as Record<K, number>
  for (const k of Object.keys(columns) as K[]) {
    at[k] = names.findIndex(n => columns[k].includes(n))
    if (at[k] < 0 && !optional.includes(k)) throw new Error(`Column "${columns[k][0]}" is missing. The first line must contain column names.`)
  }
  return rows.map(r => {
    const out = { line: r.line } as { line: number } & Record<K, string>
    for (const k of Object.keys(at) as K[]) (out as Record<K, string>)[k] = (at[k] < 0 ? '' : r.cells[at[k]]) ?? ''
    return out
  })
}

/** Text starting with = + - @ would run as a formula when the report is opened in a spreadsheet. */
export function writeCsv(rows: (string | null)[][]): string {
  return rows.map(r => r.map(v => {
    let s = v ?? ''
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
  }).join(',')).join('\r\n') + '\r\n'
}
