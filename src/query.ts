// Database queries: turns { property, op, value } conditions into the filters Notion's queryCollection takes.
// Operator names and value shapes follow what saved views hold (notion_inspect prints them under "views")
import { parsePageId } from 'notion-utils'
import { findColumn, resolveUser, type SchemaProp, type User } from './write.js'

export const OPS = [
  'is', 'is_not', 'contains', 'not_contains', 'starts_with', 'ends_with',
  'gt', 'gte', 'lt', 'lte', 'before', 'after', 'on_or_before', 'on_or_after', 'is_empty', 'is_not_empty',
] as const
export type Op = (typeof OPS)[number]
export type Condition = { property: string; op: Op; value?: string | number | boolean | Array<string | number> }
export type Sort = { property: string; direction?: 'ascending' | 'descending' }
type Schema = Record<string, SchemaProp>
type Filter = { property: string; filter: { operator: string; value?: unknown } } | { operator: 'and' | 'or'; filters: Filter[] }

type OpMap = Partial<Record<Op, string>>
const EMPTY: OpMap = { is_empty: 'is_empty', is_not_empty: 'is_not_empty' }
const STRING: OpMap = {
  is: 'string_is', is_not: 'string_is_not', contains: 'string_contains', not_contains: 'string_does_not_contain',
  starts_with: 'string_starts_with', ends_with: 'string_ends_with', ...EMPTY,
}
const NUMBER: OpMap = {
  is: 'number_equals', is_not: 'number_does_not_equal', gt: 'number_greater_than', gte: 'number_greater_than_or_equal_to',
  lt: 'number_less_than', lte: 'number_less_than_or_equal_to', ...EMPTY,
}
const DATE: OpMap = {
  is: 'date_is', before: 'date_is_before', after: 'date_is_after',
  on_or_before: 'date_is_on_or_before', on_or_after: 'date_is_on_or_after', ...EMPTY,
}
const PERSON: OpMap = { contains: 'person_contains', not_contains: 'person_does_not_contain', ...EMPTY }

const OPERATORS: Record<string, OpMap> = {
  title: STRING, text: STRING, url: STRING, email: STRING, phone_number: STRING,
  number: NUMBER, auto_increment_id: NUMBER,
  date: DATE, created_time: DATE, last_edited_time: DATE,
  person: PERSON, created_by: PERSON, last_edited_by: PERSON,
  select: { is: 'enum_is', is_not: 'enum_is_not', ...EMPTY },
  status: { is: 'status_is', is_not: 'status_is_not', ...EMPTY },
  multi_select: { contains: 'enum_contains', not_contains: 'enum_does_not_contain', ...EMPTY },
  checkbox: { is: 'checkbox_is', is_not: 'checkbox_is_not' },
  relation: { contains: 'relation_contains', not_contains: 'relation_does_not_contain', ...EMPTY },
  file: EMPTY,
}
const PERSON_TYPES = new Set(['person', 'created_by', 'last_edited_by'])

// Whether a person is given by name, which needs the users seen in the database's rows
export const needsUsers = (schema: Schema, conditions: Condition[]) =>
  conditions.some(c => {
    if (!PERSON_TYPES.has(findColumn(schema, c.property)[1].type)) return false
    return [c.value ?? []].flat().some(v => !parsePageId(String(v)))
  })

function filterValue(p: SchemaProp, v: string | number | boolean, users: User[]): unknown {
  const s = String(v).trim()
  const exact = (value: unknown) => ({ type: 'exact', value })
  switch (p.type) {
    case 'number':
      if (!s || Number.isNaN(Number(s))) throw new Error(`「${p.name}」は数値で指定してください: ${v}`)
      return exact(Number(s))
    case 'auto_increment_id': {
      // Accept the ID as shown in the web app too, with its prefix ("ABC-123")
      const n = s.match(/^(?:.*-)?(\d+)$/)?.[1]
      if (!n) throw new Error(`「${p.name}」は番号で指定してください: ${v}`)
      return exact(Number(n))
    }
    case 'checkbox':
      if (!/^(true|false)$/i.test(s)) throw new Error(`「${p.name}」は true か false で指定してください: ${v}`)
      return exact(/^true$/i.test(s))
    case 'select':
    case 'multi_select':
    case 'status': {
      const known = (p.options ?? []).map(o => o.value)
      const hit = known.includes(String(v)) ? String(v) : known.find(o => o.trim() === s)
      if (hit === undefined) throw new Error(`「${p.name}」に選択肢「${v}」はありません。選べる値: ${known.join(' / ') || '(なし)'}`)
      return p.type === 'status' ? { type: 'is_option', value: hit } : exact(hit)
    }
    case 'date':
    case 'created_time':
    case 'last_edited_time':
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`「${p.name}」は YYYY-MM-DD で指定してください（期間は on_or_after と on_or_before の2つに分ける）: ${v}`)
      return exact({ type: 'date', start_date: s })
    case 'person':
    case 'created_by':
    case 'last_edited_by':
      return exact({ table: 'notion_user', id: resolveUser(s, users, p.name) })
    case 'relation': {
      const id = parsePageId(s, { uuid: true })
      if (!id) throw new Error(`「${p.name}」はページの URL か ID で指定してください: ${v}`)
      return exact(id)
    }
    default:
      return exact(String(v))
  }
}

function toFilter(schema: Schema, c: Condition, users: User[]): Filter {
  const [property, p] = findColumn(schema, c.property)
  const ops = OPERATORS[p.type]
  if (!ops) throw new Error(`「${p.name}」（${p.type}）での絞り込みには対応していません。`)
  const operator = ops[c.op]
  if (!operator) throw new Error(`「${p.name}」（${p.type}）に ${c.op} は使えません。使えるもの: ${Object.keys(ops).join(' / ')}`)
  if (c.op === 'is_empty' || c.op === 'is_not_empty') return { property, filter: { operator } }
  const values = [c.value ?? []].flat()
  if (!values.length || values.some(v => String(v).trim() === '')) {
    throw new Error(`「${p.name}」の value を指定してください（空かどうかで絞り込むなら is_empty / is_not_empty）。`)
  }
  const filters = values.map((v): Filter => ({ property, filter: { operator, value: filterValue(p, v, users) } }))
  if (filters.length === 1) return filters[0]
  // A list means "any of these"; for the negative operators, "none of these"
  return { operator: c.op === 'is_not' || c.op === 'not_contains' ? 'and' : 'or', filters }
}

// Filters for the view passed to getCollectionData, which joins the top level with "and"
export function buildFilters(schema: Schema, conditions: Condition[], match: 'all' | 'any', users: User[]): Filter[] {
  const filters = conditions.map(c => toFilter(schema, c, users))
  return match === 'any' && filters.length > 1 ? [{ operator: 'or', filters }] : filters
}

export const buildSorts = (schema: Schema, sorts: Sort[]) =>
  sorts.map(s => {
    const [property, p] = findColumn(schema, s.property)
    if (p.type === 'button') throw new Error(`「${p.name}」（${p.type}）では並び替えられません。`)
    return { property, direction: s.direction ?? 'ascending' }
  })
