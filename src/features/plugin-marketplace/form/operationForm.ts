import type { PluginFieldText, PluginOperationFields } from '../presentation.ts'

/**
 * Operation description -> tool form model.
 *
 * The description stays the single source of truth: parameter validation
 * mirrors what pymss enforces when the operation runs, and `x-pymss` hints
 * only affect presentation. Unknown or malformed hints are ignored.
 */

export type OperationPort = Record<string, unknown>
export type OperationDescription = {
  id: string
  title?: string
  description?: string
  inputs: Record<string, OperationPort>
  params: Record<string, unknown>
  outputs: Record<string, OperationPort>
  specDigest?: string
}

/** Formats Studio's input scanner accepts as audio. */
export const AUDIO_EXTENSIONS = ['wav', 'mp3', 'flac', 'm4a', 'aac', 'ogg', 'opus'] as const

type FieldBase = { name: string; label: string; description?: string; required: boolean }
export type NumberField = FieldBase & {
  kind: 'number'; integer: boolean; minimum?: number; maximum?: number; step: number; unit?: string; default?: number
}
export type ChoiceField = FieldBase & { kind: 'choice'; options: { value: string | number; label: string }[]; default?: string | number }
export type BooleanField = FieldBase & { kind: 'boolean'; default: boolean }
export type TextField = FieldBase & { kind: 'text'; default?: string }
export type FormField = NumberField | ChoiceField | BooleanField | TextField

export type FormInput = { name: string; kind: 'audio' | 'file'; label?: string; description?: string; extensions: string[] }
export type FormOutput = { name: string; type: string; label?: string }

export type OperationForm = {
  operation: string
  inputs: FormInput[]
  fields: FormField[]
  outputs: FormOutput[]
  /** Whether the operation saves files, so an output directory applies. */
  writesFiles: boolean
  /** Set when the operation needs inputs or parameters the form cannot provide. */
  unsupported: 'input' | 'parameter' | null
  warnings: string[]
}

export type FieldError =
  | { code: 'required' | 'type' | 'integer' | 'choice' }
  | { code: 'range'; minimum?: number; maximum?: number }

type Hints = { order?: number; step?: number; unit?: string }

const PARAMETER_TYPES = new Set(['number', 'integer', 'string', 'boolean'])
const FILE_OUTPUT_TYPES = new Set(['audio', 'file'])
const UNIT_LIMIT = 16

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function finite(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Shape check of a worker description before it is used to build a form. */
export function isOperationDescription(value: unknown, operation: string): value is OperationDescription {
  return isRecord(value) && value.id === operation && isRecord(value.inputs) && isRecord(value.outputs) && isRecord(value.params)
    && Object.values(value.inputs).every(isRecord) && Object.values(value.outputs).every(isRecord)
    && (value.specDigest === undefined || (typeof value.specDigest === 'string' && /^[0-9a-f]{64}$/.test(value.specDigest)))
}

function readHints(source: Record<string, unknown>, where: string, warnings: string[]): Hints {
  const raw = source['x-pymss']
  if (raw === undefined) return {}
  if (!isRecord(raw)) {
    warnings.push(`${where}: x-pymss must be an object`)
    return {}
  }
  const hints: Hints = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'order' && finite(value) !== undefined) hints.order = value as number
    else if (key === 'step' && finite(value) !== undefined && (value as number) > 0) hints.step = value as number
    else if (key === 'unit' && text(value) && (value as string).trim().length <= UNIT_LIMIT) hints.unit = (value as string).trim()
    else warnings.push(`${where}: ignored x-pymss.${key}`)
  }
  return hints
}

type Ranked<T> = { name: string; value: T; hints: Hints }

/** Fields in `x-pymss.order`, then by name; descriptions arrive with sorted keys. */
function ranked<T>(entries: Record<string, T>, group: string, warnings: string[]): Ranked<T>[] {
  return Object.entries(entries)
    .map(([name, value]) => ({ name, value, hints: isRecord(value) ? readHints(value, `${group}.${name}`, warnings) : {} }))
    .sort((left, right) => ((left.hints.order ?? Infinity) - (right.hints.order ?? Infinity))
      || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
}

/** Readable fallback for an undocumented field name: `threshold_db` -> `Threshold db`. */
export function humanizeName(name: string) {
  const words = name.replace(/[_-]+/g, ' ').trim()
  return words ? words[0].toUpperCase() + words.slice(1) : name
}

function buildField(name: string, schema: Record<string, unknown>, required: boolean, localized: PluginFieldText, hints: Hints,
  where: string, warnings: string[]): FormField | null {
  const base = {
    name, required,
    label: text(localized.title) || text(schema.title) || humanizeName(name),
    description: text(localized.description) || text(schema.description),
  }
  const type = schema.type
  if (typeof type !== 'string' || !PARAMETER_TYPES.has(type)) return null
  if (schema.enum !== undefined) {
    const values = schema.enum
    if (!Array.isArray(values) || !values.length || type === 'boolean'
      || !values.every(value => (typeof value === 'string' && type === 'string') || (finite(value) !== undefined && type !== 'string'))) return null
    return withDefault<ChoiceField>({
      ...base, kind: 'choice',
      options: values.map(value => ({ value, label: text(localized.options?.[String(value)]) || String(value) })),
    }, schema.default)
  }
  if (type === 'boolean') return { ...base, kind: 'boolean', default: schema.default === true }
  if (type === 'string') return withDefault<TextField>({ ...base, kind: 'text' }, schema.default)
  const integer = type === 'integer'
  const minimum = finite(schema.minimum), maximum = finite(schema.maximum)
  let step = hints.step
  if (step !== undefined && integer && !Number.isInteger(step)) {
    warnings.push(`${where}: ignored fractional x-pymss.step for an integer`)
    step = undefined
  }
  // Without a declared step, a bounded number moves in about a hundredth of its range.
  step ??= integer ? 1 : minimum !== undefined && maximum !== undefined && maximum > minimum
    ? 10 ** Math.floor(Math.log10((maximum - minimum) / 100)) : 1
  return withDefault<NumberField>({ ...base, kind: 'number', integer, step, unit: hints.unit, minimum, maximum }, schema.default)
}

function withDefault<T extends FormField>(field: T, value: unknown): T {
  return value !== undefined && value !== null && fieldError(field, value) === null ? { ...field, default: value } : field
}

export function buildOperationForm(description: OperationDescription, localized: PluginOperationFields = {}): OperationForm {
  const warnings: string[] = []
  let unsupported: OperationForm['unsupported'] = null
  const inputs: FormInput[] = []
  for (const { name, value: port } of ranked(description.inputs, 'inputs', warnings)) {
    if (port.type !== 'audio' && port.type !== 'file') {
      unsupported ??= 'input'
      continue
    }
    const extensions = Array.isArray(port.extensions)
      ? [...new Set(port.extensions.filter((value): value is string => typeof value === 'string').map(value => value.replace(/^\./, '').toLowerCase()))]
      : []
    const inputText = localized.inputs?.[name] || {}
    inputs.push({
      name, kind: port.type, extensions,
      label: text(inputText.title) || text(port.title), description: text(inputText.description) || text(port.description),
    })
  }
  const params = description.params
  if (params.type !== undefined && params.type !== 'object') unsupported ??= 'parameter'
  const required = new Set(Array.isArray(params.required) ? params.required : [])
  const fields: FormField[] = []
  for (const { name, value: schema, hints } of ranked(isRecord(params.properties) ? params.properties : {}, 'params', warnings)) {
    const field = isRecord(schema)
      ? buildField(name, schema, required.has(name), localized.params?.[name] || {}, hints, `params.${name}`, warnings)
      : null
    if (field) fields.push(field)
    else unsupported ??= 'parameter'
  }
  const outputs = ranked(description.outputs, 'outputs', warnings).map(({ name, value: port }) => ({
    name, type: typeof port.type === 'string' ? port.type : '',
    label: text(localized.outputs?.[name]?.title) || text(port.title),
  }))
  return {
    operation: description.id, inputs, fields, outputs,
    writesFiles: outputs.some(output => FILE_OUTPUT_TYPES.has(output.type)),
    unsupported, warnings,
  }
}

export function fieldError(field: FormField, value: unknown): FieldError | null {
  if (value === undefined || value === null || value === '') return field.required ? { code: 'required' } : null
  switch (field.kind) {
    case 'number':
      if (finite(value) === undefined) return { code: 'type' }
      if (field.integer && !Number.isInteger(value)) return { code: 'integer' }
      if ((field.minimum !== undefined && (value as number) < field.minimum) || (field.maximum !== undefined && (value as number) > field.maximum)) {
        return { code: 'range', minimum: field.minimum, maximum: field.maximum }
      }
      return null
    case 'choice':
      return field.options.some(option => Object.is(option.value, value)) ? null : { code: 'choice' }
    case 'boolean':
      return typeof value === 'boolean' ? null : { code: 'type' }
    case 'text':
      return typeof value === 'string' ? null : { code: 'type' }
  }
}

export function formErrors(form: OperationForm, values: Record<string, unknown>) {
  return Object.fromEntries(form.fields.flatMap(field => {
    const error = fieldError(field, values[field.name])
    return error ? [[field.name, error]] : []
  })) as Record<string, FieldError>
}

export function defaultValues(form: OperationForm): Record<string, unknown> {
  return Object.fromEntries(form.fields.flatMap(field => field.default === undefined ? [] : [[field.name, field.default]]))
}

/** An empty text value is kept only where it replaces a default; elsewhere it means unset. */
function clearsDefault(field: FormField, value: unknown) {
  return value === '' && field.kind === 'text' && field.default !== undefined
}

/** Saved values that are still valid for the current description; defaults fill the rest. */
export function restoreValues(form: OperationForm, saved: unknown): Record<string, unknown> {
  const values = defaultValues(form)
  if (!isRecord(saved)) return values
  for (const field of form.fields) {
    const value = saved[field.name]
    if (value === undefined || value === null || (value === '' && !clearsDefault(field, value))) continue
    if (fieldError(field, value) === null) values[field.name] = value
  }
  return values
}

function extension(path: string) {
  const name = path.split(/[\\/]/).pop() || ''
  const index = name.lastIndexOf('.')
  return index > 0 ? name.slice(index + 1).toLowerCase() : ''
}

export function acceptedExtensions(input: FormInput): readonly string[] {
  return input.kind === 'audio' ? AUDIO_EXTENSIONS : input.extensions
}

export function acceptsPath(input: FormInput, path: string) {
  const allowed = acceptedExtensions(input)
  return !allowed.length || allowed.includes(extension(path))
}

export function operationRequest(form: OperationForm, description: OperationDescription, inputs: Record<string, string>,
  values: Record<string, unknown>, outputDir: string) {
  return {
    operation: form.operation,
    // Audio ports are decoded by the worker; file ports receive their path.
    inputs: Object.fromEntries(form.inputs.map(input => {
      const path = (inputs[input.name] || '').trim()
      return [input.name, input.kind === 'audio' ? { kind: 'file', path } : path]
    })),
    // A cleared text field with a default is sent empty so that the default does not return.
    params: Object.fromEntries(form.fields.flatMap(field => {
      const value = values[field.name]
      return value === undefined || value === null || (value === '' && !clearsDefault(field, value)) ? [] : [[field.name, value]]
    })),
    ...(description.specDigest ? { expectedSpecDigest: description.specDigest } : {}),
    // Files nested in structured outputs are saved too, so the directory is always sent.
    ...(outputDir.trim() ? { outputDir: outputDir.trim() } : {}),
  }
}

export function canRunForm(form: OperationForm, inputs: Record<string, string>, values: Record<string, unknown>) {
  return form.unsupported === null && form.inputs.every(input => Boolean(inputs[input.name]?.trim()))
    && !Object.keys(formErrors(form, values)).length
}

/** A saved file; `key` names its entry when it is nested in a structured output. */
export type ResultFile = { name: string; key?: string; path: string; audio: boolean; mediaType?: string }
export type ResultEntry =
  | { name: string; kind: 'value'; text: string }
  | { name: string; kind: 'table'; rows: [string, string][] }
  | { name: string; kind: 'document'; text: string }

function scalarText(value: unknown) {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(6)))
  return String(value)
}

const isScalar = (value: unknown) => value === null || ['string', 'number', 'boolean'].includes(typeof value)

function savedFile(name: string, output: unknown, key?: string): ResultFile | null {
  if (!isRecord(output) || (output.kind !== 'audio_file' && output.kind !== 'file') || !text(output.path)) return null
  const mediaType = text(output.mediaType)
  return {
    name, ...(key === undefined ? {} : { key }), path: output.path as string,
    audio: output.kind === 'audio_file' || Boolean(mediaType?.startsWith('audio/')), mediaType,
  }
}

/** Worker outputs grouped for display: saved files, then values in declared order. */
export function summarizeOutputs(form: OperationForm, outputs: Record<string, unknown>) {
  const declared = form.outputs.map(output => output.name)
  const names = [...declared.filter(name => name in outputs), ...Object.keys(outputs).filter(name => !declared.includes(name)).sort()]
  const files: ResultFile[] = []
  const entries: ResultEntry[] = []
  for (const name of names) {
    const output = outputs[name]
    if (!isRecord(output)) continue
    const file = savedFile(name, output)
    if (file) {
      files.push(file)
      continue
    }
    let value = output.value
    // Files saved inside structured outputs are listed with the other files.
    if (output.kind === 'object' && isRecord(value)) {
      const rest = Object.entries(value).filter(([key, item]) => {
        const nested = savedFile(name, item, key)
        if (nested) files.push(nested)
        return !nested
      })
      if (!rest.length) continue
      value = Object.fromEntries(rest)
    } else if (output.kind === 'array' && Array.isArray(value)) {
      const rest = value.filter((item, index) => {
        const nested = savedFile(name, item, String(index + 1))
        if (nested) files.push(nested)
        return !nested
      })
      if (!rest.length && value.length) continue
      value = rest
    }
    if (output.kind === 'scalar' || output.kind === 'opaque') {
      entries.push({ name, kind: 'value', text: scalarText(value) })
    } else if (output.kind === 'object' && isRecord(value) && Object.values(value).every(isScalar)) {
      entries.push({ name, kind: 'table', rows: Object.entries(value).map(([key, item]) => [key, scalarText(item)]) })
    } else if (output.kind === 'array' && value === undefined && Array.isArray(output.shape)) {
      entries.push({ name, kind: 'value', text: `${scalarText(output.dtype)} [${output.shape.join(' × ')}]` })
    } else {
      entries.push({ name, kind: 'document', text: JSON.stringify(value ?? output, null, 2) })
    }
  }
  return { files, entries }
}
